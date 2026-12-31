//! Discover listening servers launched from Duckweed and share them publicly.
//!
//! Ownership is derived from process ancestry. A PID must descend from a live
//! PTY shell or headless agent before it can be listed, stopped, or tunneled.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;

use crate::agent_proc::{hide_console, AgentProcManager};
use crate::process_tree::{self, ProcessInfo};
use crate::pty::PtyManager;

#[path = "port_sharing.rs"]
mod sharing;
type RouteResolver = Arc<dyn Fn(u16) -> Option<Vec<String>> + Send + Sync>;

#[derive(Clone, Debug)]
struct Listener {
    address: String,
    port: u16,
    pid: u32,
}

#[derive(Clone, Debug)]
struct Owner {
    id: String,
    kind: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ForwardStatus {
    Ready,
    Reconnecting,
}

#[derive(Clone, Debug, Serialize)]
pub struct ForwardInfo {
    pub id: String,
    pub target_pid: u32,
    pub target_port: u16,
    pub url: String,
    pub warning: Option<String>,
    pub status: ForwardStatus,
}

#[derive(Clone, Debug, Serialize)]
pub struct PortInfo {
    pub pid: u32,
    pub port: u16,
    pub address: String,
    pub process: String,
    pub owner_id: String,
    pub owner_kind: String,
    pub forward: Option<ForwardInfo>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PortSnapshot {
    pub ports: Vec<PortInfo>,
    pub scanned_at: u64,
}

/// One process a thread left running, below its shell or agent.
#[derive(Clone, Debug, Serialize)]
pub struct ProcessEntry {
    pub pid: u32,
    pub parent: u32,
    pub name: String,
    pub command: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub started_at: Option<u64>,
    pub activity: Option<u64>,
    pub owner_id: String,
    pub owner_kind: String,
    /// When the thread's own shell or agent started. A helper an agent brings
    /// up with itself is told apart from later work by this.
    pub owner_started_at: Option<u64>,
    /// 0 for something the thread started itself, 1 for what that started.
    pub depth: u32,
}

/// Everything running under Duckweed's threads, with the ports it listens on.
#[derive(Clone, Debug, Serialize)]
pub struct ProcessSnapshot {
    pub processes: Vec<ProcessEntry>,
    pub ports: Vec<PortInfo>,
    pub scanned_at: u64,
}

struct ForwardRecord {
    info: ForwardInfo,
    owner_id: String,
    missing_since: Option<std::time::Instant>,
    tunnel: Arc<ManagedTunnel>,
    proxy: OriginProxy,
}

struct PublicTunnel {
    child: Child,
    url: String,
    lines: mpsc::Receiver<String>,
}

impl Drop for PublicTunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct TunnelRuntime {
    process: Option<PublicTunnel>,
    url: String,
    warning: Option<String>,
    status: ForwardStatus,
}

struct ManagedTunnel {
    runtime: Mutex<TunnelRuntime>,
    stop: Arc<AtomicBool>,
}

struct OriginProxy {
    stop: Arc<AtomicBool>,
    connections: ActiveConnections,
}

struct ActiveConnection {
    client: TcpStream,
    target: Option<TcpStream>,
}

type ActiveConnections = Arc<Mutex<HashMap<u64, ActiveConnection>>>;
const TUNNEL_READY_PATH: &str = "/.well-known/duckweed-tunnel-ready";

#[derive(Default)]
struct PortInner {
    forwards: Mutex<HashMap<String, ForwardRecord>>,
    start_lock: Mutex<()>,
    shutting_down: AtomicBool,
}

#[derive(Clone, Default)]
pub struct PortManager {
    inner: Arc<PortInner>,
}

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn reconcile_target(
    info: &mut ForwardInfo,
    owner_id: &str,
    missing_since: &mut Option<std::time::Instant>,
    listeners: &[Listener],
    owners: &HashMap<u32, Owner>,
) -> bool {
    if !owners.values().any(|owner| owner.id == owner_id) {
        return false;
    }
    if let Some(listener) = listeners.iter().find(|listener| {
        listener.port == info.target_port
            && owners
                .get(&listener.pid)
                .is_some_and(|owner| owner.id == owner_id)
    }) {
        info.target_pid = listener.pid;
        *missing_since = None;
        true
    } else {
        // Development watchers briefly replace their server process.
        missing_since
            .get_or_insert_with(std::time::Instant::now)
            .elapsed()
            <= Duration::from_secs(30)
    }
}

impl PortManager {
    fn forwards(&self) -> Vec<ForwardInfo> {
        self.inner
            .forwards
            .lock()
            .unwrap()
            .values()
            .map(|record| {
                let mut info = record.info.clone();
                let runtime = record.tunnel.runtime.lock().unwrap();
                info.url = runtime.url.clone();
                info.warning = runtime.warning.clone();
                info.status = runtime.status.clone();
                info
            })
            .collect()
    }

    fn stop_for_target(&self, pid: u32) {
        let ids: Vec<String> = self
            .inner
            .forwards
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, record)| record.info.target_pid == pid)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            let _ = self.stop(&id);
        }
    }

    fn reconcile(&self, listeners: &[Listener], owners: &HashMap<u32, Owner>) {
        let mut stale = Vec::new();
        for (id, record) in self.inner.forwards.lock().unwrap().iter_mut() {
            if !reconcile_target(
                    &mut record.info,
                    &record.owner_id,
                    &mut record.missing_since,
                    listeners,
                    owners,
                )
            {
                stale.push(id.clone());
            }
        }
        for id in stale {
            let _ = self.stop(&id);
        }
    }

    pub fn start(
        &self,
        pid: u32,
        target_port: u16,
        target_address: &str,
        owner_id: &str,
        tools_dir: &Path,
        routes: RouteResolver,
    ) -> Result<ForwardInfo, String> {
        let _start_guard = self.inner.start_lock.lock().map_err(err)?;
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err("Duckweed is shutting down".into());
        }
        if let Some(existing) = self
            .forwards()
            .into_iter()
            .find(|forward| forward.target_pid == pid && forward.target_port == target_port)
        {
            return Ok(existing);
        }

        let (proxy, proxy_port) =
            start_origin_proxy_with_routes(target_address, target_port, routes)?;
        // The provider's readiness endpoint proves routing, but not that the
        // selected listener actually speaks HTTP (it could be a database).
        let local_check = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(err)
            .and_then(|client| {
                client
                    .head(format!("http://127.0.0.1:{proxy_port}/"))
                    .send()
                    .map_err(err)
            });
        if !matches!(&local_check, Ok(response) if !response.headers().contains_key("x-duckweed-proxy-error"))
        {
            proxy.stop();
            return Err(
                "The local server did not respond over HTTP. Start an HTTP server and try again."
                    .into(),
            );
        }
        let process = match start_public_tunnel(proxy_port, tools_dir, &proxy.stop) {
            Ok(tunnel) => tunnel,
            Err(error) => {
                proxy.stop();
                return Err(error);
            }
        };
        let id = format!("tunnel-{pid}-{target_port}");
        let info = ForwardInfo {
            id: id.clone(),
            target_pid: pid,
            target_port,
            warning: provider_warning(&process.url),
            url: process.url.clone(),
            status: ForwardStatus::Ready,
        };
        let tunnel = Arc::new(ManagedTunnel {
            runtime: Mutex::new(TunnelRuntime {
                url: process.url.clone(),
                warning: info.warning.clone(),
                status: ForwardStatus::Ready,
                process: Some(process),
            }),
            stop: proxy.stop.clone(),
        });

        let mut forwards = self.inner.forwards.lock().unwrap();
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err("Duckweed is shutting down".into());
        }
        forwards.insert(
            id,
            ForwardRecord {
                info: info.clone(),
                owner_id: owner_id.to_string(),
                missing_since: None,
                tunnel: tunnel.clone(),
                proxy,
            },
        );
        supervise_public_tunnel(tunnel, proxy_port, tools_dir.to_path_buf());
        Ok(info)
    }

    pub fn stop(&self, id: &str) -> Result<(), String> {
        if let Some(record) = self.inner.forwards.lock().unwrap().remove(id) {
            stop_tunnel(&record);
        }
        Ok(())
    }

    pub fn stop_all(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        let ids: Vec<String> = self
            .inner
            .forwards
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        for id in ids {
            let _ = self.stop(&id);
        }
    }
}

impl OriginProxy {
    fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        if let Ok(mut connections) = self.connections.lock() {
            for (_, connection) in connections.drain() {
                let _ = connection.client.shutdown(Shutdown::Both);
                if let Some(target) = connection.target {
                    let _ = target.shutdown(Shutdown::Both);
                }
            }
        }
    }
}

impl Drop for OriginProxy {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
fn start_origin_proxy(
    target_address: &str,
    target_port: u16,
) -> Result<(OriginProxy, u16), String> {
    let addresses = origin_addresses(target_address);
    start_origin_proxy_with_routes(
        target_address,
        target_port,
        Arc::new(move |port| (port == target_port).then(|| addresses.clone())),
    )
}

fn start_origin_proxy_with_routes(
    target_address: &str,
    target_port: u16,
    routes: RouteResolver,
) -> Result<(OriginProxy, u16), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|error| format!("could not prepare public sharing: {error}"))?;
    listener.set_nonblocking(true).map_err(err)?;
    let proxy_port = listener.local_addr().map_err(err)?.port();
    let stop = Arc::new(AtomicBool::new(false));
    let connections = ActiveConnections::default();
    let thread_stop = Arc::clone(&stop);
    let thread_connections = Arc::clone(&connections);
    let addresses = origin_addresses(target_address);
    let host_header = format!("localhost:{target_port}");
    std::thread::Builder::new()
        .name(format!("public-origin-{proxy_port}"))
        .spawn(move || {
            origin_proxy_loop(
                listener,
                target_port,
                addresses,
                host_header,
                thread_stop,
                thread_connections,
                routes,
            )
        })
        .map_err(err)?;
    Ok((OriginProxy { stop, connections }, proxy_port))
}

fn origin_proxy_loop(
    listener: TcpListener,
    target_port: u16,
    addresses: Vec<String>,
    host_header: String,
    stop: Arc<AtomicBool>,
    connections: ActiveConnections,
    routes: RouteResolver,
) {
    let mut next_id = 0_u64;
    while !stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((client, _)) => {
                // Keep the listener nonblocking so the stop flag is observed,
                // but wait normally for data on accepted connections. Tunnel
                // providers can connect a moment before sending the request.
                if client.set_nonblocking(false).is_err() {
                    let _ = client.shutdown(Shutdown::Both);
                    continue;
                }
                let Ok(tracked_client) = client.try_clone() else {
                    let _ = client.shutdown(Shutdown::Both);
                    continue;
                };
                let id = next_id;
                next_id = next_id.wrapping_add(1);
                connections.lock().unwrap().insert(
                    id,
                    ActiveConnection {
                        client: tracked_client,
                        target: None,
                    },
                );
                let connection_stop = Arc::clone(&stop);
                let connection_list = Arc::clone(&connections);
                let connection_addresses = addresses.clone();
                let connection_host = host_header.clone();
                let connection_routes = Arc::clone(&routes);
                crate::memory::spawn(move || {
                    proxy_http_connection(
                        client,
                        target_port,
                        &connection_addresses,
                        &connection_host,
                        id,
                        connection_stop,
                        connection_list,
                        connection_routes,
                    )
                });
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(_) => break,
        }
    }
}

fn proxy_http_connection(
    mut client: TcpStream,
    target_port: u16,
    addresses: &[String],
    host_header: &str,
    id: u64,
    stop: Arc<AtomicBool>,
    connections: ActiveConnections,
    routes: RouteResolver,
) {
    let _ = client.set_read_timeout(Some(Duration::from_secs(15)));
    let (head, trailing) = match read_request_head(&mut client) {
        Ok(request) => request,
        Err(_) => {
            remove_connection(&connections, id);
            let _ = client.shutdown(Shutdown::Both);
            return;
        }
    };
    let _ = client.set_read_timeout(None);
    if is_tunnel_readiness_request(&head) {
        let _ = client.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 14\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nduckweed-ready",
        );
        remove_connection(&connections, id);
        let _ = client.shutdown(Shutdown::Write);
        return;
    }
    let primary_port = target_port;
    let public_request = head.clone();
    let (head, target_port, route_addresses) = match sharing::route_request(
        &head,
        target_port,
        &routes,
    ) {
        Ok(route) => route,
        Err(_) => {
            let _ = client.write_all(
                    b"HTTP/1.1 403 Forbidden\r\nX-Duckweed-Proxy-Error: unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
            remove_connection(&connections, id);
            return;
        }
    };
    let addresses = route_addresses.as_deref().unwrap_or(addresses);
    let route_host = format!("localhost:{target_port}");
    let host_header = if route_addresses.is_some() {
        &route_host
    } else {
        host_header
    };
    let target = addresses
        .iter()
        .filter_map(|address| address.parse::<IpAddr>().ok())
        .find_map(|address| {
            TcpStream::connect_timeout(
                &SocketAddr::new(address, target_port),
                Duration::from_secs(3),
            )
            .ok()
        });
    let Some(mut target) = target else {
        let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nX-Duckweed-Proxy-Error: unavailable\r\nContent-Length: 24\r\nConnection: close\r\n\r\nLocal server unavailable");
        remove_connection(&connections, id);
        let _ = client.shutdown(Shutdown::Both);
        return;
    };
    let Ok(tracked_target) = target.try_clone() else {
        remove_connection(&connections, id);
        return;
    };
    if let Some(connection) = connections.lock().unwrap().get_mut(&id) {
        connection.target = Some(tracked_target);
    }

    let result = sharing::prepare_request_for_origin(
        &head,
        host_header,
        &sharing::browser_origin_host(&public_request, primary_port),
    )
    .and_then(|prepared| rewrite_prepared_request_head(&prepared, host_header))
    .and_then(|rewritten| target.write_all(&rewritten));
    if result.is_err() || stop.load(Ordering::Acquire) {
        remove_connection(&connections, id);
        let _ = client.shutdown(Shutdown::Both);
        let _ = target.shutdown(Shutdown::Both);
        return;
    }

    proxy_both_directions(client, target, trailing, &public_request, primary_port);
    remove_connection(&connections, id);
}

fn is_tunnel_readiness_request(head: &[u8]) -> bool {
    std::str::from_utf8(head)
        .ok()
        .and_then(|raw| raw.lines().next())
        .and_then(|line| {
            let mut parts = line.split_whitespace();
            Some((parts.next()?, parts.next()?))
        })
        .is_some_and(|(method, path)| method == "GET" && path == TUNNEL_READY_PATH)
}

fn read_request_head(stream: &mut TcpStream) -> io::Result<(Vec<u8>, Vec<u8>)> {
    const MAX_HEAD: usize = 64 * 1024;
    let mut received = Vec::new();
    let mut chunk = [0_u8; 2048];
    loop {
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "connection closed before the HTTP request",
            ));
        }
        received.extend_from_slice(&chunk[..count]);
        if let Some(end) = received.windows(4).position(|window| window == b"\r\n\r\n") {
            if end + 4 > MAX_HEAD {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "HTTP request headers are too large",
                ));
            }
            let trailing = received.split_off(end + 4);
            return Ok((received, trailing));
        }
        if received.len() > MAX_HEAD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP request headers are too large",
            ));
        }
    }
}

#[cfg(test)]
fn rewrite_request_head(head: &[u8], host: &str) -> io::Result<Vec<u8>> {
    let head = sharing::prepare_request(head, host)?;
    rewrite_prepared_request_head(&head, host)
}

fn rewrite_prepared_request_head(head: &[u8], host: &str) -> io::Result<Vec<u8>> {
    let raw = std::str::from_utf8(head)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid HTTP request headers"))?;
    let upgrade = raw.lines().any(|line| {
        line.split_once(':')
            .filter(|(name, _)| name.eq_ignore_ascii_case("upgrade"))
            .is_some()
    });
    let mut output = String::new();
    let mut wrote_host = false;
    let mut wrote_connection = false;
    for line in raw.trim_end_matches("\r\n\r\n").split("\r\n") {
        if let Some((name, _)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("host") {
                output.push_str(&format!("Host: {host}\r\n"));
                wrote_host = true;
                continue;
            }
            if name.eq_ignore_ascii_case("connection") && !upgrade {
                output.push_str("Connection: close\r\n");
                wrote_connection = true;
                continue;
            }
        }
        output.push_str(line);
        output.push_str("\r\n");
    }
    if !wrote_host {
        output.push_str(&format!("Host: {host}\r\n"));
    }
    if !upgrade && !wrote_connection {
        output.push_str("Connection: close\r\n");
    }
    output.push_str("\r\n");
    Ok(output.into_bytes())
}

fn proxy_both_directions(
    client: TcpStream,
    target: TcpStream,
    trailing: Vec<u8>,
    request: &[u8],
    port: u16,
) {
    let Ok(client_reader) = client.try_clone() else {
        return;
    };
    let Ok(mut target_writer) = target.try_clone() else {
        return;
    };
    let raw = std::str::from_utf8(request).unwrap_or("");
    let Ok(framing) = sharing::http::framing(raw, true) else {
        return;
    };
    let upgrade = sharing::http::header(raw, "upgrade").is_some();
    let upstream = crate::memory::spawn(move || {
        let mut reader = BufReader::new(io::Cursor::new(trailing).chain(client_reader));
        if upgrade {
            let _ = io::copy(&mut reader, &mut target_writer);
            let _ = target_writer.shutdown(Shutdown::Write);
        } else if sharing::http::copy_body(&mut reader, &mut target_writer, framing).is_err() {
            let _ = target_writer.shutdown(Shutdown::Both);
        } else {
            // Observe disconnects without forwarding pipelined requests past
            // routing/ownership checks. Preserve a client's TCP half-close.
            let _ = io::copy(&mut reader, &mut io::sink());
            let _ = target_writer.shutdown(Shutdown::Write);
        }
    });
    let mut target_reader = target;
    let mut client_writer = client;
    let _ = sharing::forward_response(&mut target_reader, &mut client_writer, request, port);
    let _ = client_writer.shutdown(Shutdown::Both);
    let _ = target_reader.shutdown(Shutdown::Both);
    let _ = upstream.join();
}

fn remove_connection(connections: &ActiveConnections, id: u64) {
    connections.lock().unwrap().remove(&id);
}

fn origin_addresses(address: &str) -> Vec<String> {
    let address = address.trim_matches(['[', ']']);
    if address == "*" {
        return vec!["127.0.0.1".to_string(), "::1".to_string()];
    }
    match address.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) if ip.is_unspecified() => {
            vec!["127.0.0.1".to_string(), "::1".to_string()]
        }
        Ok(IpAddr::V6(ip)) if ip.is_unspecified() => {
            vec!["::1".to_string(), "127.0.0.1".to_string()]
        }
        _ => vec![address.to_string()],
    }
}

fn stop_tunnel(record: &ForwardRecord) {
    record.proxy.stop();
    if let Ok(mut runtime) = record.tunnel.runtime.lock() {
        runtime.process.take();
    }
}

impl Drop for ForwardRecord {
    fn drop(&mut self) {
        stop_tunnel(self);
    }
}

fn provider_warning(url: &str) -> Option<String> {
    url.contains(".trycloudflare.com").then(|| "This provider does not support live event streams (SSE). Apps that use them may not fully work.".into())
}

fn wait_unless_stopped(stop: &AtomicBool, duration: Duration) -> bool {
    let deadline = std::time::Instant::now() + duration;
    while !stop.load(Ordering::Acquire) {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return true;
        }
        std::thread::sleep(remaining.min(Duration::from_millis(200)));
    }
    false
}

fn publish_tunnel(runtime: &mut TunnelRuntime, process: PublicTunnel) {
    runtime.url = process.url.clone();
    runtime.warning = provider_warning(&process.url);
    runtime.status = ForwardStatus::Ready;
    runtime.process = Some(process);
}

/// An SSH process can stay connected after its public route has expired.
/// Keep consuming provider events and check the actual HTTP route, independently
/// of WebView timers (which pause while the desktop window is minimized).
fn supervise_public_tunnel(tunnel: Arc<ManagedTunnel>, proxy_port: u16, tools_dir: PathBuf) {
    spawn_tunnel_supervisor(tunnel, proxy_port, tools_dir, Duration::from_secs(15));
}

fn spawn_tunnel_supervisor(
    tunnel: Arc<ManagedTunnel>,
    proxy_port: u16,
    tools_dir: PathBuf,
    probe_interval: Duration,
) -> std::thread::JoinHandle<()> {
    crate::memory::spawn(move || {
        let client = match public_probe_client() {
            Ok(client) => client,
            Err(_) => return,
        };
        let mut next_probe = std::time::Instant::now() + probe_interval;
        let mut failures = 0;
        let mut retry_delay = Duration::from_secs(2);
        while wait_unless_stopped(&tunnel.stop, Duration::from_millis(750)) {
            let (current_url, announced_url, exited) = {
                let mut runtime = tunnel.runtime.lock().unwrap();
                let mut announced = None;
                let exited = if let Some(process) = runtime.process.as_mut() {
                    for line in process.lines.try_iter() {
                        if let Some(url) = extract_public_url(&line) {
                            announced = Some(url);
                        }
                    }
                    !matches!(process.child.try_wait(), Ok(None))
                } else {
                    true
                };
                (runtime.url.clone(), announced, exited)
            };
            let mut reconnect = exited;
            if let Some(url) = announced_url.filter(|url| *url != current_url) {
                {
                    let mut runtime = tunnel.runtime.lock().unwrap();
                    runtime.status = ForwardStatus::Reconnecting;
                    runtime.warning = Some(
                        "The provider changed the public address. Verifying the new link...".into(),
                    );
                }
                if wait_for_reachable_public_url(&url, &tunnel.stop).is_ok() {
                    if tunnel.stop.load(Ordering::Acquire) {
                        break;
                    }
                    let mut runtime = tunnel.runtime.lock().unwrap();
                    runtime.url = url;
                    runtime.warning = provider_warning(&runtime.url);
                    runtime.status = ForwardStatus::Ready;
                    failures = 0;
                    next_probe = std::time::Instant::now() + probe_interval;
                } else {
                    reconnect = true;
                }
            } else if !reconnect && std::time::Instant::now() >= next_probe {
                let result = probe_public_url(&client, &current_url);
                let mut runtime = tunnel.runtime.lock().unwrap();
                if result.is_ok() {
                    failures = 0;
                    runtime.warning = provider_warning(&runtime.url);
                    runtime.status = ForwardStatus::Ready;
                } else {
                    failures += 1;
                    runtime.status = ForwardStatus::Reconnecting;
                    runtime.warning = Some("The public link is unavailable. Checking the connection...".into());
                    reconnect = failures >= 2;
                }
                next_probe = std::time::Instant::now() + probe_interval;
            }
            if !reconnect || tunnel.stop.load(Ordering::Acquire) {
                continue;
            }
            let previous = {
                let mut runtime = tunnel.runtime.lock().unwrap();
                runtime.status = ForwardStatus::Reconnecting;
                runtime.warning = Some("Reconnecting the public link. Its address may change.".into());
                runtime.process.take()
            };
            drop(previous);
            match start_public_tunnel(proxy_port, &tools_dir, &tunnel.stop) {
                Ok(process) => {
                    if tunnel.stop.load(Ordering::Acquire) {
                        break;
                    }
                    publish_tunnel(&mut tunnel.runtime.lock().unwrap(), process);
                    failures = 0;
                    retry_delay = Duration::from_secs(2);
                    next_probe = std::time::Instant::now() + probe_interval;
                }
                Err(error) => {
                    tunnel.runtime.lock().unwrap().warning = Some(format!("Reconnecting the public link: {error}"));
                    if !wait_unless_stopped(&tunnel.stop, retry_delay) {
                        break;
                    }
                    retry_delay = (retry_delay * 2).min(Duration::from_secs(60));
                }
            }
        }
    })
}

fn start_public_tunnel(
    proxy_port: u16,
    tools_dir: &Path,
    stop: &AtomicBool,
) -> Result<PublicTunnel, String> {
    if stop.load(Ordering::Acquire) {
        return Err("Public sharing was stopped".into());
    }
    let mut failures = Vec::new();
    // localhost.run publishes every lhr.life hostname through a wildcard DNS
    // record, so phones and ISP resolvers can resolve a new link immediately.
    // Cloudflare Quick Tunnel hostnames are registered individually and can
    // remain NXDOMAIN in mobile DNS caches after Duckweed has created them.
    if executable_on_path("ssh").is_some() {
        match start_ssh_tunnel(proxy_port, tools_dir, stop) {
            Ok(tunnel) => return Ok(tunnel),
            Err(error) => failures.push(format!("SSH: {error}")),
        }
    }
    if stop.load(Ordering::Acquire) {
        return Err("Public sharing was stopped".into());
    }
    if let Some(cloudflared) = find_tunnel_executable("cloudflared", tools_dir) {
        match start_cloudflare_tunnel(cloudflared, proxy_port, stop) {
            Ok(tunnel) => return Ok(tunnel),
            Err(error) => failures.push(format!("Cloudflare: {error}")),
        }
    }
    if stop.load(Ordering::Acquire) {
        return Err("Public sharing was stopped".into());
    }
    if let Some(ngrok) = find_tunnel_executable("ngrok", tools_dir) {
        match start_ngrok_tunnel(ngrok, proxy_port, stop) {
            Ok(tunnel) => return Ok(tunnel),
            Err(error) => failures.push(format!("ngrok: {error}")),
        }
    }
    if failures.is_empty() {
        Err("Public sharing requires cloudflared or OpenSSH".to_string())
    } else {
        Err(format!(
            "No public tunnel passed the connection check. {}",
            failures.join(" ")
        ))
    }
}

fn start_ngrok_tunnel(
    ngrok: PathBuf,
    proxy_port: u16,
    stop: &AtomicBool,
) -> Result<PublicTunnel, String> {
    let origin = format!("http://127.0.0.1:{proxy_port}");
    let mut command = Command::new(ngrok);
    command.args(["http", &origin, "--log", "stdout", "--log-format", "json"]);
    start_verified_tunnel(command, stop)
}

fn start_cloudflare_tunnel(
    cloudflared: PathBuf,
    proxy_port: u16,
    stop: &AtomicBool,
) -> Result<PublicTunnel, String> {
    let origin = format!("http://127.0.0.1:{proxy_port}");
    let mut command = Command::new(cloudflared);
    // HTTP/2 uses TCP and is more reliable on networks that block
    // the UDP traffic used by QUIC.
    command.args([
        "tunnel",
        "--no-autoupdate",
        "--protocol",
        "http2",
        "--url",
        &origin,
    ]);
    // The public URL is followed by an end-to-end HTTP readiness check, so
    // there is no need to depend on cloudflared's changing connection-log
    // wording before proceeding.
    start_verified_tunnel(command, stop)
}

fn public_probe_client() -> Result<reqwest::blocking::Client, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(err)
}

fn probe_public_url(client: &reqwest::blocking::Client, url: &str) -> Result<(), String> {
    let readiness_url = format!("{}{}", url.trim_end_matches('/'), TUNNEL_READY_PATH);
    let mut response = client.get(&readiness_url)
        .header(reqwest::header::USER_AGENT, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
        .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send().map_err(err)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("the public connection check returned HTTP {}", response.status()));
    }
    let mut body = String::new();
    response.by_ref().take(1024).read_to_string(&mut body).map_err(err)?;
    if body == "duckweed-ready" {
        Ok(())
    } else {
        Err(
            "the provider returned a browser warning or another page instead of the shared server"
                .into(),
        )
    }
}

fn wait_for_reachable_public_url(url: &str, stop: &AtomicBool) -> Result<(), String> {
    let client = public_probe_client()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let mut last_error = "the public address was not reachable".to_string();
    // Use an ordinary browser identity and the system resolver. Bypassing DNS
    // or provider warning pages can approve links that visitors cannot open.
    while std::time::Instant::now() < deadline {
        if stop.load(Ordering::Acquire) {
            return Err("Public sharing was stopped".into());
        }
        match probe_public_url(&client, url) {
            Ok(()) => return Ok(()),
            Err(error) => last_error = error,
        }
        if !wait_unless_stopped(stop, Duration::from_millis(750)) {
            return Err("Public sharing was stopped".into());
        }
    }
    Err(format!(
        "The public link could not be verified in a browser: {last_error}"
    ))
}

#[cfg(test)]
enum PublicDns {
    Addresses(Vec<SocketAddr>),
    NotFound,
    Unavailable,
}

#[cfg(test)]
fn lookup_public_dns(host: &str) -> PublicDns {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(4))
        .build()
    {
        Ok(client) => client,
        Err(_) => return PublicDns::Unavailable,
    };
    let query_url = format!("https://cloudflare-dns.com/dns-query?name={host}&type=A");
    let response = match client
        .get(query_url)
        .header(reqwest::header::ACCEPT, "application/dns-json")
        .send()
    {
        Ok(response) if response.status().is_success() => response,
        _ => return PublicDns::Unavailable,
    };
    let payload = match response.json::<serde_json::Value>() {
        Ok(payload) => payload,
        Err(_) => return PublicDns::Unavailable,
    };
    match payload.get("Status").and_then(|status| status.as_u64()) {
        Some(3) => PublicDns::NotFound,
        Some(0) => {
            let addresses: Vec<SocketAddr> = payload
                .get("Answer")
                .and_then(|answer| answer.as_array())
                .into_iter()
                .flatten()
                .filter(|answer| answer.get("type").and_then(|kind| kind.as_u64()) == Some(1))
                .filter_map(|answer| answer.get("data").and_then(|data| data.as_str()))
                .filter_map(|address| address.parse::<IpAddr>().ok())
                .map(|address| SocketAddr::new(address, 443))
                .collect();
            if addresses.is_empty() {
                PublicDns::Unavailable
            } else {
                PublicDns::Addresses(addresses)
            }
        }
        _ => PublicDns::Unavailable,
    }
}

fn start_ssh_tunnel(
    proxy_port: u16,
    tools_dir: &Path,
    stop: &AtomicBool,
) -> Result<PublicTunnel, String> {
    let ssh = executable_on_path("ssh").ok_or_else(|| "OpenSSH is not installed".to_string())?;
    std::fs::create_dir_all(tools_dir).map_err(err)?;
    let known_hosts = tools_dir.join("public-tunnel-known-hosts");
    let known_hosts_option = format!("UserKnownHostsFile={}", known_hosts.display());
    let reverse = format!("80:127.0.0.1:{proxy_port}");
    let mut command = Command::new(ssh);
    command.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        &known_hosts_option,
        "-R",
        &reverse,
        "nokey@localhost.run",
        "--",
        "--no-inject-http-proxy-headers",
    ]);
    start_verified_tunnel(command, stop)
}

fn start_verified_tunnel(command: Command, stop: &AtomicBool) -> Result<PublicTunnel, String> {
    if stop.load(Ordering::Acquire) {
        return Err("Public sharing was stopped".into());
    }
    let (child, lines) = spawn_tunnel_process(command)?;
    let mut tunnel = PublicTunnel {
        child,
        lines,
        url: String::new(),
    };
    tunnel.url = wait_for_tunnel_url(&mut tunnel.child, &tunnel.lines, stop)?;
    wait_for_reachable_public_url(&tunnel.url, stop)?;
    Ok(tunnel)
}

fn spawn_tunnel_process(mut command: Command) -> Result<(Child, mpsc::Receiver<String>), String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start the tunnel helper: {error}"))?;
    let (sender, lines) = mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        drain_tunnel_output(stdout, sender.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        drain_tunnel_output(stderr, sender);
    }
    Ok((child, lines))
}

fn drain_tunnel_output(reader: impl Read + Send + 'static, sender: mpsc::Sender<String>) {
    crate::memory::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            let _ = sender.send(line);
        }
    });
}

fn wait_for_tunnel_url(
    child: &mut Child,
    lines: &mpsc::Receiver<String>,
    stop: &AtomicBool,
) -> Result<String, String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(35);
    let mut public_url = None;
    let mut recent = Vec::new();

    while std::time::Instant::now() < deadline {
        if stop.load(Ordering::Acquire) {
            return Err("Public sharing was stopped".into());
        }
        match lines.recv_timeout(Duration::from_millis(200)) {
            Ok(line) => {
                if public_url.is_none() {
                    public_url = extract_public_url(&line);
                }
                if recent.len() == 12 {
                    recent.remove(0);
                }
                recent.push(line);
                if let Some(url) = public_url.as_ref() {
                    return Ok(url.clone());
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(recent_helper_error(&recent).unwrap_or_else(|| {
                    "The tunnel helper closed its output before returning an address".into()
                }));
            }
        }

        if let Some(status) = child.try_wait().map_err(err)? {
            let detail = recent_helper_error(&recent).unwrap_or_else(|| {
                "the tunnel helper exited before returning an address".to_string()
            });
            return Err(format!("public sharing stopped ({status}): {detail}"));
        }
    }

    if let Some(url) = public_url {
        return Ok(url);
    }
    Err("timed out while creating the public address; check your internet connection".to_string())
}

fn extract_public_url(line: &str) -> Option<String> {
    line.match_indices("https://").find_map(|(start, _)| {
        let candidate: String = line[start..]
            .chars()
            .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '/' | '.' | '-'))
            .collect();
        let host = candidate.strip_prefix("https://")?;
        let reserved = matches!(
            host,
            "admin.localhost.run" | "docs.localhost.run" | "www.localhost.run" | "localhost.run"
        );
        let valid_provider = host.ends_with(".trycloudflare.com")
            || host.ends_with(".pinggy.link")
            || host.ends_with(".ngrok-free.app")
            || host.ends_with(".ngrok.app")
            || host.ends_with(".ngrok-free.dev")
            || host.ends_with(".lhr.life")
            || (host.ends_with(".localhost.run") && !reserved);
        (valid_provider
            && host
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-')))
        .then_some(candidate)
    })
}

fn compact_helper_error(line: &str) -> String {
    serde_json::from_str::<serde_json::Value>(line)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .or_else(|| value.get("error"))
                .or_else(|| value.get("err"))
                .and_then(|message| message.as_str())
                .map(|message| message.chars().take(240).collect())
        })
        .unwrap_or_else(|| line.chars().take(240).collect())
}

fn recent_helper_error(lines: &[String]) -> Option<String> {
    lines
        .iter()
        .rev()
        .filter(|line| serde_json::from_str::<serde_json::Value>(line).is_ok())
        .map(|line| compact_helper_error(line))
        .find(|line| !line.trim().is_empty())
        .or_else(|| {
            lines
                .iter()
                .rev()
                .map(|line| compact_helper_error(line))
                .find(|line| {
                    let line = line.trim();
                    !line.is_empty() && line != "ERROR:"
                })
        })
}

fn executable_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let names = if cfg!(windows) {
        vec![format!("{name}.exe"), name.to_string()]
    } else {
        vec![name.to_string()]
    };
    std::env::split_paths(&path)
        .flat_map(|dir| names.iter().map(move |candidate| dir.join(candidate)))
        .find(|candidate| candidate.is_file())
}

fn find_tunnel_executable(name: &str, tools_dir: &Path) -> Option<PathBuf> {
    let executable_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    let managed = tools_dir.join(&executable_name);
    if managed.is_file() {
        return Some(managed);
    }
    if let Some(executable) = executable_on_path(name) {
        return Some(executable);
    }

    #[cfg(windows)]
    {
        if name == "cloudflared" {
            if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
                let local_app_data = PathBuf::from(local_app_data);
                let link = local_app_data
                    .join("Microsoft")
                    .join("WinGet")
                    .join("Links")
                    .join(&executable_name);
                if link.is_file() {
                    return Some(link);
                }

                let packages = local_app_data
                    .join("Microsoft")
                    .join("WinGet")
                    .join("Packages");
                if let Ok(entries) = std::fs::read_dir(packages) {
                    for package in entries.flatten() {
                        if !package
                            .file_name()
                            .to_string_lossy()
                            .starts_with("Cloudflare.cloudflared_")
                        {
                            continue;
                        }
                        let executable = package.path().join(&executable_name);
                        if executable.is_file() {
                            return Some(executable);
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
            .into_iter()
            .map(|directory| Path::new(directory).join(&executable_name))
            .find(|candidate| candidate.is_file())
    }

    #[cfg(windows)]
    None
}

/// Use the same validated ancestry for jobs, listeners and stop requests.
struct ManagedTree {
    processes: Vec<ProcessInfo>,
    roots: Vec<(u32, Owner)>,
    owners: HashMap<u32, Owner>,
}

fn managed_tree(terminals: &PtyManager, agents: &AgentProcManager) -> ManagedTree {
    managed_tree_from_roots(
        process_tree::process_snapshot(),
        managed_roots(terminals, agents),
        process_tree::parent_check(),
    )
}

/// The shell of every terminal and the launcher of every agent.
fn managed_roots(terminals: &PtyManager, agents: &AgentProcManager) -> Vec<(u32, Owner)> {
    let mut roots = Vec::new();
    for (id, pid) in terminals.root_processes() {
        roots.push((
            pid,
            Owner {
                id,
                kind: "terminal",
            },
        ));
    }
    for (id, pid) in agents.root_processes() {
        roots.push((pid, Owner { id, kind: "agent" }));
    }
    roots
}

/// Console hosts are plumbing for a child, never something the user started.
fn is_console_host(process_name: &str) -> bool {
    matches!(
        executable_stem(process_name).as_str(),
        "conhost" | "openconsole"
    )
}

/// Batch shims (`claude.cmd`, `codex.cmd`) run the real agent as a child of
/// `cmd`. That child is the agent itself, not work the agent started.
fn is_batch_wrapper(process_name: &str) -> bool {
    executable_stem(process_name) == "cmd"
}

fn executable_stem(process_name: &str) -> String {
    let executable = Path::new(process_name)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(process_name)
        .to_ascii_lowercase();
    executable
        .strip_suffix(".exe")
        .unwrap_or(&executable)
        .to_string()
}

struct OwnedProcess {
    process: ProcessInfo,
    owner: Owner,
    /// The shell or agent process this one descends from.
    anchor: u32,
    depth: u32,
}

/// Descendants of the managed roots in tree order, without the roots.
///
/// A thread's shell or agent is the thread; what the Processes tool lists is
/// the work underneath it. Each owner's processes stay together, parents ahead
/// of their children, so the list reads as a tree without being one.
fn owned_processes(
    processes: &[ProcessInfo],
    roots: Vec<(u32, Owner)>,
) -> Vec<OwnedProcess> {
    let by_pid: HashMap<u32, &ProcessInfo> = processes
        .iter()
        .map(|process| (process.pid, process))
        .collect();
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for process in processes {
        if process.pid != process.ppid {
            children.entry(process.ppid).or_default().push(process.pid);
        }
    }
    for pids in children.values_mut() {
        pids.sort_unstable();
    }

    // The first owner to claim a root keeps it, matching `managed_tree_from_roots`.
    let mut anchors: Vec<(u32, Owner)> = Vec::new();
    let mut anchored: HashSet<u32> = HashSet::new();
    for (pid, owner) in roots {
        if anchored.insert(pid) {
            anchors.push((pid, owner));
        }
    }
    let wrapped: Vec<(u32, Owner)> = anchors
        .iter()
        .filter(|(pid, owner)| {
            owner.kind == "agent"
                && by_pid
                    .get(pid)
                    .is_some_and(|process| is_batch_wrapper(&process.name))
        })
        .flat_map(|(pid, owner)| {
            children
                .get(pid)
                .into_iter()
                .flatten()
                .map(|child| (*child, owner.clone()))
                .collect::<Vec<_>>()
        })
        .collect();
    for (pid, owner) in wrapped {
        if anchored.insert(pid) {
            anchors.push((pid, owner));
        }
    }
    anchors.sort_by(|a, b| (a.1.id.as_str(), a.0).cmp(&(b.1.id.as_str(), b.0)));

    let mut seen = anchored.clone();
    let mut listed = Vec::new();
    for (root, owner) in &anchors {
        // Depth-first, lowest pid first: push children in reverse.
        let mut pending: Vec<(u32, u32)> = Vec::new();
        let push_children = |parent: u32, depth: u32, pending: &mut Vec<(u32, u32)>| {
            for child in children.get(&parent).into_iter().flatten().rev() {
                pending.push((*child, depth));
            }
        };
        push_children(*root, 0, &mut pending);
        while let Some((pid, depth)) = pending.pop() {
            // `seen` also stops a recycled pid from closing a cycle.
            if !seen.insert(pid) {
                continue;
            }
            let Some(process) = by_pid.get(&pid) else {
                continue;
            };
            if is_console_host(&process.name) {
                continue;
            }
            listed.push(OwnedProcess {
                process: (*process).clone(),
                owner: owner.clone(),
                anchor: *root,
                depth,
            });
            push_children(pid, depth + 1, &mut pending);
        }
    }
    listed
}

fn managed_tree_from_roots(
    mut processes: Vec<ProcessInfo>,
    mut roots: Vec<(u32, Owner)>,
    mut valid_parent: impl FnMut(u32, u32) -> bool,
) -> ManagedTree {
    let live: HashSet<u32> = processes.iter().map(|process| process.pid).collect();
    roots.retain(|(pid, _)| live.contains(pid));
    let mut owners = HashMap::new();
    for (pid, owner) in &roots {
        owners.entry(*pid).or_insert_with(|| owner.clone());
    }

    // Index each parent once, then visit only descendants of managed roots.
    // Already-owned roots are never overwritten when one managed process is
    // nested inside another, and the visited map also bounds malformed cycles.
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for process in &processes {
        children.entry(process.ppid).or_default().push(process.pid);
    }
    let mut pending: VecDeque<u32> = owners.keys().copied().collect();
    while let Some(parent) = pending.pop_front() {
        let Some(descendants) = children.get(&parent) else {
            continue;
        };
        let owner = owners[&parent].clone();
        for &pid in descendants {
            if let std::collections::hash_map::Entry::Vacant(entry) = owners.entry(pid) {
                if !valid_parent(parent, pid) {
                    continue;
                }
                entry.insert(owner.clone());
                pending.push_back(pid);
            }
        }
    }
    processes.retain(|process| owners.contains_key(&process.pid));
    ManagedTree {
        processes,
        roots,
        owners,
    }
}

/// Some interactive CLIs open loopback listeners for their own IPC. Those
/// sockets belong to the terminal process tree, but they are not local servers
/// the user can open or share from the Ports tool.
fn is_internal_cli_listener(process_name: &str) -> bool {
    matches!(
        executable_stem(process_name).as_str(),
        "agy" | "antigravity" | "antigravity-cli" | "cli-proxy-api"
    )
}

pub fn snapshot(
    terminals: &PtyManager,
    agents: &AgentProcManager,
    manager: &PortManager,
) -> PortSnapshot {
    let tree = managed_tree(terminals, agents);
    listening_ports(&tree.processes, &tree.owners, manager)
}

fn listening_ports(
    processes: &[ProcessInfo],
    owners: &HashMap<u32, Owner>,
    manager: &PortManager,
) -> PortSnapshot {
    let names: HashMap<u32, &str> = processes
        .iter()
        .map(|process| (process.pid, process.name.as_str()))
        .collect();
    let mut listeners = platform_listeners();
    listeners.retain(|listener| {
        owners.contains_key(&listener.pid)
            && !names
                .get(&listener.pid)
                .is_some_and(|name| is_internal_cli_listener(name))
    });

    let mut seen = HashSet::new();
    listeners.retain(|listener| seen.insert((listener.pid, listener.port)));
    listeners.sort_by_key(|listener| (listener.port, listener.pid));

    manager.reconcile(&listeners, owners);
    let forwards = manager.forwards();

    let ports = listeners
        .into_iter()
        .filter_map(|listener| {
            let owner = owners.get(&listener.pid)?;
            let forward = forwards
                .iter()
                .find(|forward| {
                    forward.target_pid == listener.pid && forward.target_port == listener.port
                })
                .cloned();
            Some(PortInfo {
                pid: listener.pid,
                port: listener.port,
                address: listener.address,
                process: names
                    .get(&listener.pid)
                    .map_or_else(|| "process".to_string(), |name| name.to_string()),
                owner_id: owner.id.clone(),
                owner_kind: owner.kind.to_string(),
                forward,
            })
        })
        .collect();

    PortSnapshot {
        ports,
        scanned_at: now_ms(),
    }
}

/// What every thread still has running, and where it listens.
pub fn processes(
    terminals: &PtyManager,
    agents: &AgentProcManager,
    manager: &PortManager,
) -> ProcessSnapshot {
    let tree = managed_tree(terminals, agents);
    let ports = listening_ports(&tree.processes, &tree.owners, manager);
    let listed = owned_processes(&tree.processes, tree.roots);
    let mut pids: HashSet<u32> = HashSet::new();
    for entry in &listed {
        pids.insert(entry.process.pid);
        pids.insert(entry.anchor);
    }
    let pids: Vec<u32> = pids.into_iter().collect();
    let details = process_tree::process_details(&pids);

    ProcessSnapshot {
        processes: listed
            .into_iter()
            .map(|entry| {
                let detail = details.get(&entry.process.pid).cloned().unwrap_or_default();
                ProcessEntry {
                    pid: entry.process.pid,
                    parent: entry.process.ppid,
                    name: entry.process.name,
                    command: detail.command,
                    started_at: detail.started_at,
                    activity: detail.activity,
                    owner_id: entry.owner.id,
                    owner_kind: entry.owner.kind.to_string(),
                    owner_started_at: details
                        .get(&entry.anchor)
                        .and_then(|anchor| anchor.started_at),
                    depth: entry.depth,
                }
            })
            .collect(),
        ports: ports.ports,
        scanned_at: ports.scanned_at,
    }
}

/// Stop one listed process and everything it started, after rechecking that
/// it still descends from a Duckweed thread. A pid can be recycled between the
/// scan the user read and the click.
pub fn stop_process(
    pid: u32,
    terminals: &PtyManager,
    agents: &AgentProcManager,
    manager: &PortManager,
) -> Result<(), String> {
    let tree = managed_tree(terminals, agents);
    let listed = owned_processes(&tree.processes, tree.roots);
    if !listed.iter().any(|entry| entry.process.pid == pid) {
        return Err("that process is no longer running under a Duckweed thread".to_string());
    }
    manager.stop_for_target(pid);
    kill_process_tree(pid)
}

pub fn forward(
    pid: u32,
    port: u16,
    terminals: &PtyManager,
    agents: &AgentProcManager,
    manager: &PortManager,
    tools_dir: &Path,
    mut owner_ids: Vec<String>,
) -> Result<ForwardInfo, String> {
    let current = snapshot(terminals, agents, manager);
    if !current
        .ports
        .iter()
        .any(|entry| entry.pid == pid && entry.port == port)
    {
        return Err("that port is no longer owned by a Duckweed process".to_string());
    }
    let target = current
        .ports
        .iter()
        .find(|entry| entry.pid == pid && entry.port == port)
        .ok_or_else(|| "that port is no longer owned by a Duckweed process".to_string())?;
    owner_ids.push(target.owner_id.clone());
    let terminals = terminals.clone();
    let agents = agents.clone();
    let primary_owner = target.owner_id.clone();
    // Coalesce page-load bursts: hundreds of assets should not launch hundreds
    // of netstat processes. Authorization snapshots live for at most 250 ms.
    type RouteSnapshot = (std::time::Instant, HashMap<u16, (u32, Vec<String>)>);
    let cache: Mutex<Option<RouteSnapshot>> = Mutex::new(None);
    let routes: RouteResolver = Arc::new(move |requested_port| {
        let mut cache = cache.lock().ok()?;
        if cache
            .as_ref()
            .is_none_or(|(at, _)| at.elapsed() >= Duration::from_millis(250))
        {
            let tree = managed_tree(&terminals, &agents);
            let mut entries: HashMap<u16, (u32, Vec<String>)> = HashMap::new();
            for listener in platform_listeners() {
                let permitted = tree.owners.get(&listener.pid).is_some_and(|owner| {
                    if listener.port == port {
                        owner.id == primary_owner
                    } else {
                        owner_ids.contains(&owner.id)
                    }
                });
                if !permitted
                    || tree.processes.iter().any(|process| {
                        process.pid == listener.pid && is_internal_cli_listener(&process.name)
                    })
                {
                    continue;
                }
                let entry = entries
                    .entry(listener.port)
                    .or_insert_with(|| (listener.pid, Vec::new()));
                if entry.0 != listener.pid {
                    continue;
                }
                for address in origin_addresses(&listener.address) {
                    if !entry.1.contains(&address) {
                        entry.1.push(address);
                    }
                }
            }
            *cache = Some((std::time::Instant::now(), entries));
        }
        cache
            .as_ref()?
            .1
            .get(&requested_port)
            .map(|(_, addresses)| addresses.clone())
    });
    manager.start(
        pid,
        port,
        &target.address,
        &target.owner_id,
        tools_dir,
        routes,
    )
}

fn kill_process_tree(pid: u32) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill");
        command.args(["/PID", &pid.to_string(), "/T", "/F"]);
        hide_console(&mut command);
        let output = command.output().map_err(err)?;
        if output.status.success() {
            return Ok(());
        }
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }

    #[cfg(unix)]
    {
        let output = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output()
            .map_err(err)?;
        if output.status.success() {
            return Ok(());
        }
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

#[cfg(windows)]
fn platform_listeners() -> Vec<Listener> {
    // Read both address families in-process. Retain the CLI fallback if the
    // native table cannot be read, so discovery still recovers on API errors.
    windows_native_listeners().unwrap_or_else(|_| windows_netstat_listeners())
}

#[cfg(windows)]
fn windows_tcp_table(family: u32) -> io::Result<Vec<u32>> {
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER,
    };
    let mut bytes = 0_u32;
    // The first call asks Windows for the required allocation size.
    let status = unsafe {
        GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut bytes,
            0,
            family,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if status != ERROR_INSUFFICIENT_BUFFER && status != NO_ERROR {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    // u32 storage provides the alignment required by both native row layouts.
    let mut table = Vec::<u32>::new();
    for _ in 0..4 {
        table.resize((bytes as usize).div_ceil(std::mem::size_of::<u32>()), 0);
        let mut capacity = (table.len() * std::mem::size_of::<u32>()) as u32;
        let status = unsafe {
            GetExtendedTcpTable(
                table.as_mut_ptr().cast(),
                &mut capacity,
                0,
                family,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if status == NO_ERROR {
            return Ok(table);
        }
        if status != ERROR_INSUFFICIENT_BUFFER {
            return Err(io::Error::from_raw_os_error(status as i32));
        }
        // Listeners may be added between the size query and the actual read.
        bytes = capacity;
    }
    Err(io::Error::other("the TCP listener table kept growing"))
}

#[cfg(windows)]
fn windows_native_listeners() -> io::Result<Vec<Listener>> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, MIB_TCP_STATE_LISTEN,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
    let mut listeners = Vec::new();
    for family in [AF_INET, AF_INET6] {
        let table = windows_tcp_table(family as u32)?;
        let count = *table
            .first()
            .ok_or_else(|| io::Error::other("empty TCP table"))? as usize;
        let (offset, row_size) = if family == AF_INET {
            (
                std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table),
                std::mem::size_of::<MIB_TCPROW_OWNER_PID>(),
            )
        } else {
            (
                std::mem::offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
                std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>(),
            )
        };
        let end = count
            .checked_mul(row_size)
            .and_then(|size| offset.checked_add(size));
        if end.is_none_or(|end| end > table.len() * std::mem::size_of::<u32>()) {
            return Err(io::Error::other("truncated TCP listener table"));
        }
        for index in 0..count {
            // Bounds were checked against the native entry count above. The
            // Windows structs contain only integer fields, so every bit pattern
            // is valid; read_unaligned also avoids layout/alignment assumptions.
            let row = unsafe { table.as_ptr().cast::<u8>().add(offset + index * row_size) };
            let (state, address, port, pid) = if family == AF_INET {
                let row = unsafe { row.cast::<MIB_TCPROW_OWNER_PID>().read_unaligned() };
                (
                    row.dwState,
                    std::net::Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()).to_string(),
                    u16::from_be(row.dwLocalPort as u16),
                    row.dwOwningPid,
                )
            } else {
                let row = unsafe { row.cast::<MIB_TCP6ROW_OWNER_PID>().read_unaligned() };
                (
                    row.dwState,
                    std::net::Ipv6Addr::from(row.ucLocalAddr).to_string(),
                    u16::from_be(row.dwLocalPort as u16),
                    row.dwOwningPid,
                )
            };
            if state == MIB_TCP_STATE_LISTEN as u32 {
                listeners.push(Listener { address, port, pid });
            }
        }
    }
    Ok(listeners)
}

#[cfg(windows)]
fn windows_netstat_listeners() -> Vec<Listener> {
    let mut command = Command::new("netstat");
    command.args(["-ano", "-p", "tcp"]);
    hide_console(&mut command);
    command
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| parse_windows_netstat(&String::from_utf8_lossy(&output.stdout)))
        .unwrap_or_default()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_listeners() -> Vec<Listener> {
    Command::new("ss")
        .args(["-ltnpH"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| parse_linux_ss(&String::from_utf8_lossy(&output.stdout)))
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn platform_listeners() -> Vec<Listener> {
    Command::new("lsof")
        .args(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| parse_macos_lsof(&String::from_utf8_lossy(&output.stdout)))
        .unwrap_or_default()
}

fn parse_endpoint(endpoint: &str) -> Option<(String, u16)> {
    let split = endpoint.rfind(':')?;
    let address = endpoint.get(..split)?.trim_matches(['[', ']']).to_string();
    let port = endpoint.get(split + 1..)?.parse().ok()?;
    Some((address, port))
}

#[cfg(any(windows, test))]
fn parse_windows_netstat(raw: &str) -> Vec<Listener> {
    raw.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 5 || !fields[0].eq_ignore_ascii_case("TCP") {
                return None;
            }
            // Windows localizes some netstat state labels. A TCP listener still
            // has a wildcard remote endpoint on port zero in every locale.
            let (_, remote_port) = parse_endpoint(fields[2])?;
            if remote_port != 0 {
                return None;
            }
            let (address, port) = parse_endpoint(fields[1])?;
            let pid = fields[4].parse().ok()?;
            Some(Listener { address, port, pid })
        })
        .collect()
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn parse_linux_ss(raw: &str) -> Vec<Listener> {
    raw.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let endpoint = fields.get(3).or_else(|| fields.get(4))?;
            let pid_start = line.find("pid=")? + 4;
            let pid_end = line[pid_start..]
                .find(|ch: char| !ch.is_ascii_digit())
                .map(|offset| pid_start + offset)
                .unwrap_or(line.len());
            let pid = line.get(pid_start..pid_end)?.parse().ok()?;
            let (address, port) = parse_endpoint(endpoint)?;
            Some(Listener { address, port, pid })
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn parse_macos_lsof(raw: &str) -> Vec<Listener> {
    let mut pid = None;
    let mut listeners = Vec::new();
    for line in raw.lines() {
        if let Some(value) = line.strip_prefix('p') {
            pid = value.parse().ok();
        } else if let (Some(owner), Some(endpoint)) = (pid, line.strip_prefix('n')) {
            if let Some((address, port)) = parse_endpoint(endpoint) {
                listeners.push(Listener {
                    address,
                    port,
                    pid: owner,
                });
            }
        }
    }
    listeners
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_keeps_the_url_only_for_the_same_owner_and_within_the_grace_period() {
        let mut info = ForwardInfo {
            id: "share".into(),
            target_pid: 10,
            target_port: 3000,
            url: "https://shared.example".into(),
            warning: None,
            status: ForwardStatus::Ready,
        };
        let mut missing = None;
        let mut owners = HashMap::from([(
            1,
            Owner {
                id: "pane".into(),
                kind: "terminal",
            },
        )]);
        assert!(reconcile_target(
            &mut info,
            "pane",
            &mut missing,
            &[],
            &owners
        ));
        assert!(missing.is_some());
        owners.insert(
            11,
            Owner {
                id: "pane".into(),
                kind: "terminal",
            },
        );
        let listeners = [Listener {
            address: "::1".into(),
            port: 3000,
            pid: 11,
        }];
        assert!(reconcile_target(
            &mut info,
            "pane",
            &mut missing,
            &listeners,
            &owners
        ));
        assert_eq!(info.target_pid, 11);
        assert_eq!(info.url, "https://shared.example");
        assert!(missing.is_none());
        owners.insert(
            11,
            Owner {
                id: "different-pane".into(),
                kind: "terminal",
            },
        );
        missing = Some(std::time::Instant::now() - Duration::from_secs(31));
        assert!(!reconcile_target(
            &mut info,
            "pane",
            &mut missing,
            &listeners,
            &owners
        ));
        assert!(!reconcile_target(
            &mut info,
            "pane",
            &mut None,
            &listeners,
            &HashMap::new()
        ));
    }

    #[test]
    fn parses_windows_ipv4_and_ipv6_listeners() {
        let raw = "  TCP    127.0.0.1:3000    0.0.0.0:0    LISTENING    42\n\
                   TCP    [::]:5173         [::]:0       LISTENING    99\n\
                   TCP    127.0.0.1:4000    1.2.3.4:20   ESTABLISHED  42";
        let ports = parse_windows_netstat(raw);
        assert_eq!(ports.len(), 2);
        assert_eq!((ports[0].port, ports[0].pid), (3000, 42));
        assert_eq!((ports[1].port, ports[1].pid), (5173, 99));
    }

    #[cfg(windows)]
    #[test]
    fn native_windows_discovery_includes_live_ipv4_and_ipv6_listener_owners() {
        let ipv4 = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let ipv6 = TcpListener::bind(("::1", 0)).unwrap();
        let pid = std::process::id();
        let listeners = windows_native_listeners().unwrap();
        for (listener, address) in [(&ipv4, "127.0.0.1"), (&ipv6, "::1")] {
            let port = listener.local_addr().unwrap().port();
            assert!(
                listeners.iter().any(|entry| {
                    entry.pid == pid && entry.port == port && entry.address == address
                }),
                "missing native listener {address}:{port} for PID {pid}"
            );
        }
        let netstat = windows_netstat_listeners();
        // The legacy `netstat -p tcp` fallback only reports IPv4 on Windows.
        let port = ipv4.local_addr().unwrap().port();
        assert!(netstat
            .iter()
            .any(|entry| entry.pid == pid && entry.port == port));
    }

    #[test]
    fn parses_linux_ss_listener() {
        let raw = "LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:((\"node\",pid=321,fd=21))";
        let ports = parse_linux_ss(raw);
        assert_eq!(ports.len(), 1);
        assert_eq!((ports[0].port, ports[0].pid), (3000, 321));
    }

    #[test]
    fn tunneling_uses_explicit_listener_addresses_and_maps_wildcards() {
        assert_eq!(origin_addresses("192.168.1.20"), vec!["192.168.1.20"]);
        assert_eq!(origin_addresses("0.0.0.0"), vec!["127.0.0.1", "::1"]);
        assert_eq!(origin_addresses("::"), vec!["::1", "127.0.0.1"]);
        assert_eq!(origin_addresses("*"), vec!["127.0.0.1", "::1"]);
    }

    #[test]
    fn public_proxy_rewrites_hosts_and_closes_regular_http_connections() {
        let request = b"GET / HTTP/1.1\r\nHost: random.lhr.life\r\nAccept: */*\r\n\r\n";
        let rewritten =
            String::from_utf8(rewrite_request_head(request, "localhost:5173").unwrap()).unwrap();
        assert!(rewritten.contains("\r\nHost: localhost:5173\r\n"));
        assert!(rewritten.contains("\r\nConnection: close\r\n"));
        assert!(!rewritten.contains("random.lhr.life"));
    }

    #[test]
    fn public_proxy_preserves_websocket_upgrades() {
        let request = b"GET /socket HTTP/1.1\r\nHost: random.lhr.life\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
        let rewritten =
            String::from_utf8(rewrite_request_head(request, "localhost:3000").unwrap()).unwrap();
        assert!(rewritten.contains("\r\nHost: localhost:3000\r\n"));
        assert!(rewritten.contains("\r\nConnection: Upgrade\r\n"));
        assert!(!rewritten.contains("Connection: close"));
    }

    #[test]
    fn recognizes_only_the_internal_tunnel_readiness_request() {
        assert!(is_tunnel_readiness_request(
            b"GET /.well-known/duckweed-tunnel-ready HTTP/1.1\r\nHost: public.example\r\n\r\n"
        ));
        assert!(!is_tunnel_readiness_request(
            b"POST /.well-known/duckweed-tunnel-ready HTTP/1.1\r\nHost: public.example\r\n\r\n"
        ));
        assert!(!is_tunnel_readiness_request(
            b"GET / HTTP/1.1\r\nHost: public.example\r\n\r\n"
        ));
    }

    #[test]
    fn public_health_check_rejects_missing_routes_and_browser_warning_pages() {
        for (response, expected) in [
            ("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 26\r\nConnection: close\r\n\r\n<h1>no tunnel here :(</h1>", false),
            ("HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nwarning", false),
            ("HTTP/1.1 200 OK\r\nContent-Length: 14\r\nConnection: close\r\n\r\nduckweed-ready", true),
        ] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let (head, _) = read_request_head(&mut stream).unwrap();
                assert!(is_tunnel_readiness_request(&head));
                stream.write_all(response.as_bytes()).unwrap();
            });
            let client = reqwest::blocking::Client::builder()
                .no_proxy().timeout(Duration::from_secs(2)).build().unwrap();
            assert_eq!(probe_public_url(&client, &url).is_ok(), expected);
            server.join().unwrap();
        }
    }

    #[test]
    fn stopped_shares_do_not_start_helpers_or_wait_for_network_retries() {
        let stopped = AtomicBool::new(true);
        assert!(!wait_unless_stopped(&stopped, Duration::from_secs(60)));
        assert!(start_public_tunnel(1, Path::new("unused"), &stopped).is_err());
    }

    #[test]
    fn extracts_only_valid_localhost_run_addresses() {
        assert_eq!(
            extract_public_url("Your tunnel is https://tiny-river.lhr.life"),
            Some("https://tiny-river.lhr.life".to_string())
        );
        assert_eq!(
            extract_public_url("docs: https://admin.localhost.run tunnel: https://abc123.lhr.life"),
            Some("https://abc123.lhr.life".to_string())
        );
        assert_eq!(
            extract_public_url("https://random-name.localhost.run is ready"),
            Some("https://random-name.localhost.run".to_string())
        );
        assert_eq!(
            extract_public_url("https://small-cloud-pond.trycloudflare.com is ready"),
            Some("https://small-cloud-pond.trycloudflare.com".to_string())
        );
        assert_eq!(
            extract_public_url("https://example.com should not be accepted"),
            None
        );
        assert_eq!(extract_public_url("https://admin.localhost.run"), None);
    }

    #[test]
    fn extracts_a_readable_tunnel_helper_error() {
        assert_eq!(
            compact_helper_error(r#"{"level":"error","message":"connection refused"}"#),
            "connection refused"
        );
        assert_eq!(
            recent_helper_error(&[
                r#"{"lvl":"eror","err":"authentication failed"}"#.to_string(),
                "ERROR:".to_string(),
            ]),
            Some("authentication failed".to_string())
        );
    }

    #[test]
    fn origin_proxy_forwards_http_and_rewrites_the_host() {
        use std::io::{Read, Write};
        use std::sync::mpsc;

        let origin = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let (request_tx, request_rx) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = origin.accept().unwrap();
            let mut bytes = [0_u8; 4096];
            let count = stream.read(&mut bytes).unwrap();
            request_tx
                .send(String::from_utf8_lossy(&bytes[..count]).to_string())
                .unwrap();
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\nduckweed-tunnel",
                )
                .unwrap();
        });

        let (proxy, proxy_port) = start_origin_proxy("127.0.0.1", origin_port).unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: public.example\r\n\r\n")
            .unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        proxy.stop();
        server.join().unwrap();

        let request = request_rx.recv().unwrap();
        assert!(request.contains("\r\nHost: localhost:"));
        assert!(request.contains("\r\nConnection: close\r\n"));
        assert!(response.ends_with("duckweed-tunnel"));
    }

    #[test]
    fn origin_proxy_does_not_forward_empty_tunnel_probes() {
        let origin = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        origin.set_nonblocking(true).unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let (proxy, proxy_port) = start_origin_proxy("127.0.0.1", origin_port).unwrap();
        let probe = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        drop(probe);
        std::thread::sleep(Duration::from_millis(250));

        let accepted = origin.accept();
        proxy.stop();
        assert!(
            matches!(accepted, Err(error) if error.kind() == io::ErrorKind::WouldBlock),
            "an empty provider probe reached the project server"
        );
    }

    #[test]
    fn websocket_upgrade_is_bidirectional_and_stop_disconnects_it() {
        let origin = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = origin.local_addr().unwrap().port();
        let (done_tx, done_rx) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = origin.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let (head, trailing) = read_request_head(&mut stream).unwrap();
            assert!(String::from_utf8(head)
                .unwrap()
                .contains("Connection: Upgrade"));
            stream.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n").unwrap();
            let mut reader = io::Cursor::new(trailing).chain(stream.try_clone().unwrap());
            let mut frame = [0; 4];
            reader.read_exact(&mut frame).unwrap();
            assert_eq!(&frame, b"\x81\x02hi");
            stream.write_all(b"\x81\x02ok").unwrap();
            let mut byte = [0];
            let closed = match reader.read(&mut byte) {
                Ok(0) => true,
                Err(error) => matches!(
                    error.kind(),
                    io::ErrorKind::ConnectionReset
                        | io::ErrorKind::ConnectionAborted
                        | io::ErrorKind::BrokenPipe
                ),
                _ => false,
            };
            done_tx.send(closed).unwrap();
        });
        let (proxy, proxy_port) = start_origin_proxy("127.0.0.1", port).unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        client.write_all(b"GET /ws HTTP/1.1\r\nHost: public.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n\x81\x02hi").unwrap();
        let (head, trailing) = read_request_head(&mut client).unwrap();
        assert!(head.starts_with(b"HTTP/1.1 101"));
        let mut reader = io::Cursor::new(trailing).chain(client);
        let mut frame = [0; 4];
        reader.read_exact(&mut frame).unwrap();
        assert_eq!(&frame, b"\x81\x02ok");
        proxy.stop();
        assert!(done_rx.recv_timeout(Duration::from_secs(4)).unwrap());
        server.join().unwrap();
    }

    #[test]
    fn event_stream_delivers_events_before_the_origin_closes() {
        let origin = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = origin.local_addr().unwrap().port();
        let (finish_tx, finish_rx) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = origin.accept().unwrap();
            read_request_head(&mut stream).unwrap();
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n9\r\ndata: 1\n\n\r\n").unwrap();
            finish_rx.recv_timeout(Duration::from_secs(3)).unwrap();
            stream.write_all(b"0\r\n\r\n").unwrap();
        });
        let (proxy, proxy_port) = start_origin_proxy("127.0.0.1", port).unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        client
            .write_all(b"GET /events HTTP/1.1\r\nHost: public.example\r\n\r\n")
            .unwrap();
        let (_, trailing) = read_request_head(&mut client).unwrap();
        let mut reader = BufReader::new(io::Cursor::new(trailing).chain(client));
        let mut first = [0; 14];
        reader.read_exact(&mut first).unwrap();
        assert_eq!(&first, b"9\r\ndata: 1\n\n\r\n");
        finish_tx.send(()).unwrap();
        let mut rest = String::new();
        reader.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "0\r\n\r\n");
        proxy.stop();
        server.join().unwrap();
    }

    #[test]
    fn origin_proxy_waits_for_a_delayed_tunnel_request() {
        let origin = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = origin.accept().unwrap();
            let mut bytes = [0_u8; 4096];
            let _ = stream.read(&mut bytes).unwrap();
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\ndelayed",
                )
                .unwrap();
        });

        let (proxy, proxy_port) = start_origin_proxy("127.0.0.1", origin_port).unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        // Reverse-tunnel providers establish the TCP connection before the
        // HTTP request arrives. This delay used to trigger WouldBlock.
        std::thread::sleep(Duration::from_millis(180));
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: public.example\r\n\r\n")
            .unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();

        proxy.stop();
        server.join().unwrap();
        assert!(response.ends_with("delayed"));
    }

    #[test]
    fn shared_frontend_routes_backend_uploads_and_rejects_other_ports() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let backend = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let backend_port = backend.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = backend.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let (head, mut body) = read_request_head(&mut stream).unwrap();
            let mut rest = vec![0; 7 - body.len()];
            stream.read_exact(&mut rest).unwrap();
            body.extend(rest);
            assert_eq!(body, b"payload");
            assert!(head.starts_with(b"POST /api?test=1 HTTP/1.1"));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .unwrap();
        });
        let routes: RouteResolver =
            Arc::new(move |port| (port == backend_port).then(|| vec!["127.0.0.1".into()]));
        let (proxy, proxy_port) =
            start_origin_proxy_with_routes("127.0.0.1", 3000, routes).unwrap();
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let response = client
            .post(format!(
                "http://127.0.0.1:{proxy_port}/.duckweed/port/{backend_port}/api?test=1"
            ))
            .body("payload")
            .send()
            .unwrap();
        assert_eq!(response.text().unwrap(), "ok");
        let response = client
            .get(format!(
                "http://127.0.0.1:{proxy_port}/.duckweed/port/1/private"
            ))
            .send()
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::FORBIDDEN);
        proxy.stop();
        server.join().unwrap();
    }

    #[test]
    #[ignore = "requires a tunnel helper and internet access"]
    fn public_tunnel_tracks_address_changes_and_recovers_a_lost_route() {
        let origin = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        origin.set_nonblocking(true).unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let stopped = Arc::new(AtomicBool::new(false));
        let server_stop = stopped.clone();
        let server = std::thread::spawn(move || {
            while !server_stop.load(Ordering::Acquire) {
                match origin.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                        if read_request_head(&mut stream).is_ok() {
                            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\nduckweed-public");
                        }
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(10)),
                }
            }
        });
        struct ServerGuard(Arc<AtomicBool>, Option<std::thread::JoinHandle<()>>);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
                if let Some(server) = self.1.take() { let _ = server.join(); }
            }
        }
        let _server = ServerGuard(stopped, Some(server));
        let (proxy, proxy_port) = start_origin_proxy("127.0.0.1", origin_port).unwrap();
        let tools = std::env::temp_dir().join("duckweed-test-tools");
        let mut process = start_public_tunnel(proxy_port, &tools, &proxy.stop).unwrap();
        let first_pid = process.child.id();
        let first_url = process.url.clone();
        // Simulate a provider announcing a renewed URL while its SSH session
        // remains open. A second real tunnel proves that URL reaches our proxy.
        let (events, lines) = mpsc::channel();
        process.lines = lines;
        let replacement = start_public_tunnel(proxy_port, &tools, &proxy.stop).unwrap();
        let replacement_url = replacement.url.clone();
        let tunnel = Arc::new(ManagedTunnel {
            runtime: Mutex::new(TunnelRuntime {
                process: Some(process), url: first_url.clone(),
                warning: None, status: ForwardStatus::Ready,
            }),
            stop: proxy.stop.clone(),
        });
        struct SupervisorGuard(Arc<ManagedTunnel>, Option<std::thread::JoinHandle<()>>);
        impl Drop for SupervisorGuard {
            fn drop(&mut self) {
                self.0.stop.store(true, Ordering::Release);
                self.0.runtime.lock().unwrap().process.take();
                if let Some(worker) = self.1.take() { let _ = worker.join(); }
            }
        }
        let worker = spawn_tunnel_supervisor(
            tunnel.clone(),
            proxy_port,
            tools,
            Duration::from_millis(500),
        );
        let _supervisor = SupervisorGuard(tunnel.clone(), Some(worker));
        events.send(format!("Your tunnel is {replacement_url}")).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            let runtime = tunnel.runtime.lock().unwrap();
            if runtime.url == replacement_url && runtime.status == ForwardStatus::Ready { break; }
            assert!(std::time::Instant::now() < deadline, "renewed address was not adopted");
            drop(runtime);
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(tunnel.runtime.lock().unwrap().process.as_ref().unwrap().child.id(), first_pid);
        // Reproduce the screenshot: the public route returns 503 even though
        // the original helper still runs and the local proxy is healthy.
        let dead_url = format!("https://duckweed-{}.lhr.life", uuid::Uuid::new_v4().simple());
        {
            let mut runtime = tunnel.runtime.lock().unwrap();
            assert!(runtime.process.as_mut().unwrap().child.try_wait().unwrap().is_none());
            runtime.url = dead_url.clone();
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(90);
        let recovered_url = loop {
            let runtime = tunnel.runtime.lock().unwrap();
            if runtime.url != dead_url && runtime.status == ForwardStatus::Ready {
                assert_ne!(runtime.process.as_ref().unwrap().child.id(), first_pid);
                break runtime.url.clone();
            }
            assert!(std::time::Instant::now() < deadline, "lost public route was not recovered: {:?}", runtime.warning);
            drop(runtime);
            std::thread::sleep(Duration::from_millis(100));
        };
        let response = public_probe_client().unwrap().get(&recovered_url).send().unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.text().unwrap(), "duckweed-public");
        eprintln!("Address change and live-helper recovery verified: {first_url} -> {replacement_url} -> {recovered_url}");
    }

    #[test]
    #[ignore = "requires a tunnel helper and internet access"]
    fn public_tunnel_is_reachable_end_to_end() {
        let origin = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = origin.accept().unwrap();
            let mut bytes = [0_u8; 4096];
            let _ = stream.read(&mut bytes).unwrap();
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\nduckweed-public",
                )
                .unwrap();
        });

        let backend = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let backend_port = backend.local_addr().unwrap().port();
        let backend_server = std::thread::spawn(move || {
            let (mut stream, _) = backend.accept().unwrap();
            let (head, _) = read_request_head(&mut stream).unwrap();
            assert!(head.starts_with(b"GET /api HTTP/1.1"));
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}").unwrap();
        });
        let routes: RouteResolver = Arc::new(move |port| {
            (port == backend_port || port == origin_port).then(|| vec!["127.0.0.1".into()])
        });
        let (proxy, proxy_port) =
            start_origin_proxy_with_routes("127.0.0.1", origin_port, routes).unwrap();
        let tools = std::env::temp_dir().join("duckweed-missing-tools");
        let child = start_public_tunnel(proxy_port, &tools, &proxy.stop).unwrap();
        let url = child.url.clone();
        eprintln!("Verified public tunnel: {url}");
        let host = reqwest::Url::parse(&url)
            .unwrap()
            .host_str()
            .unwrap()
            .to_string();
        let PublicDns::Addresses(addresses) = lookup_public_dns(&host) else {
            panic!("public DNS did not resolve {host}");
        };
        assert!(!addresses.is_empty());
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap();
        let response = client.get(&url).send().unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.text().unwrap(), "duckweed-public");
        let response = client
            .get(format!("{url}/.duckweed/port/{backend_port}/api"))
            .send()
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.text().unwrap(), "{\"ok\":true}");

        drop(child);
        proxy.stop();
        server.join().unwrap();
        backend_server.join().unwrap();
    }

    #[test]
    #[ignore = "requires Node, internet and DUCKWEED_TEST_BROWSER pointing to Chrome or Edge"]
    fn public_browser_app_works_end_to_end() {
        struct ProcessGuard(Child);
        impl Drop for ProcessGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let browser_path = std::env::var_os("DUCKWEED_TEST_BROWSER")
            .expect("Set DUCKWEED_TEST_BROWSER to a Chromium browser executable");
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/fixtures/shared-app.mjs");
        let mut command = Command::new("node");
        command
            .arg(fixture)
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        hide_console(&mut command);
        let mut app = ProcessGuard(command.spawn().unwrap());
        let mut line = String::new();
        BufReader::new(app.0.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let ports: serde_json::Value = serde_json::from_str(&line).unwrap();
        let frontend = ports["frontend"].as_u64().unwrap() as u16;
        let backend = ports["backend"].as_u64().unwrap() as u16;
        let routes: RouteResolver = Arc::new(move |port| {
            (port == frontend || port == backend).then(|| vec!["127.0.0.1".into()])
        });
        let (proxy, proxy_port) =
            start_origin_proxy_with_routes("127.0.0.1", frontend, routes).unwrap();
        let tunnel = start_public_tunnel(
            proxy_port,
            &std::env::temp_dir().join("duckweed-test-tools"),
            &proxy.stop,
        )
        .unwrap();
        let url = tunnel.url.clone();
        eprintln!("Testing public app in Chromium: {url}");
        // Isolate this test from the user's browser profile and existing tabs.
        let profile =
            std::env::temp_dir().join(format!("duckweed-browser-test-{}", uuid::Uuid::new_v4()));
        let mut browser = Command::new(browser_path);
        browser
            .args([
                "--headless",
                "--disable-gpu",
                "--no-first-run",
                "--no-default-browser-check",
                "--dump-dom",
                "--timeout=25000",
            ])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg(&url);
        hide_console(&mut browser);
        let output = browser.output().unwrap();
        if let (Ok(profile), Ok(root)) =
            (profile.canonicalize(), std::env::temp_dir().canonicalize())
        {
            if profile.parent() == Some(root.as_path())
                && profile.file_name().is_some_and(|name| {
                    name.to_string_lossy().starts_with("duckweed-browser-test-")
                })
            {
                let _ = std::fs::remove_dir_all(profile);
            }
        }
        let dom = String::from_utf8_lossy(&output.stdout);
        let result = dom
            .split("<p id=\"result\">")
            .nth(1)
            .and_then(|s| s.split("</p>").next())
            .unwrap_or("No result element");
        eprintln!("Browser result: {result}");
        proxy.stop();
        assert!(
            output.status.success(),
            "browser failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            result,
            "PASS: fetch upload origin cookies XHR SSE WebSocket assets doctype"
        );
    }

    #[test]
    fn ownership_reaches_nested_children_in_any_snapshot_order() {
        let processes = vec![
            ProcessInfo {
                pid: 10,
                ppid: 1,
                name: "shell".into(),
            },
            ProcessInfo {
                pid: 12,
                ppid: 11,
                name: "node".into(),
            },
            ProcessInfo {
                pid: 11,
                ppid: 10,
                name: "npm".into(),
            },
            ProcessInfo {
                pid: 90,
                ppid: 1,
                name: "unrelated".into(),
            },
        ];
        let owners = managed_tree_from_roots(
            processes,
            vec![(
                10,
                Owner {
                    id: "term-1".into(),
                    kind: "terminal",
                },
            )],
            |_, _| true,
        )
        .owners;
        assert_eq!(
            owners.get(&12).map(|owner| owner.id.as_str()),
            Some("term-1")
        );
        assert!(!owners.contains_key(&90));
    }

    #[test]
    fn recycled_parent_pids_cannot_claim_jobs_or_listeners() {
        let process = |pid, ppid, name: &str| ProcessInfo {
            pid,
            ppid,
            name: name.into(),
        };
        let processes = vec![
            process(10, 1, "cmd.exe"),
            process(11, 10, "claude.exe"),
            process(12, 11, "pythonw.exe"), // Child of the previous PID 11.
            process(13, 12, "server.exe"),
            process(14, 11, "rg.exe"),
            process(15, 11, "bash.exe"),
            process(16, 15, "node.exe"), // Older than bash, newer than Claude.
            process(17, 11, "worker.exe"),
            process(18, 99, "orphan.exe"),
        ];
        let owner = Owner {
            id: "thread".into(),
            kind: "agent",
        };
        let times = HashMap::from([
            (10, 100),
            (11, 101),
            (12, 50),
            (13, 200),
            (14, 101),
            (15, 150),
            (16, 140),
        ]);
        let tree = managed_tree_from_roots(
            processes,
            vec![(10, owner.clone()), (99, owner)],
            process_tree::check_parent_times(|pid| times.get(&pid).copied()),
        );
        // Equal or unavailable timestamps preserve the reported relationship.
        for pid in [12, 13, 16, 18, 99] {
            assert!(!tree.owners.contains_key(&pid));
        }
        let listed = owned_processes(&tree.processes, tree.roots);
        let jobs: Vec<_> = listed.iter().map(|row| row.process.pid).collect();
        assert_eq!(jobs, [14, 15, 17]);
    }

    #[test]
    fn owned_processes_list_work_below_each_thread_in_tree_order() {
        let process = |pid: u32, ppid: u32, name: &str| ProcessInfo {
            pid,
            ppid,
            name: name.into(),
        };
        let processes = [
            // A terminal running a dev server.
            process(10, 1, "pwsh.exe"),
            process(11, 10, "node.exe"),
            process(13, 11, "esbuild.exe"),
            process(12, 10, "conhost.exe"),
            // An agent launched through a batch shim, with one tool running.
            process(20, 1, "cmd.exe"),
            process(21, 20, "node.exe"),
            process(22, 21, "bash.exe"),
            process(23, 22, "cargo.exe"),
            process(90, 1, "unrelated.exe"),
        ];
        let owner = |id: &str, kind: &'static str| Owner {
            id: id.into(),
            kind,
        };
        let listed = owned_processes(
            &processes,
            vec![
                (10, owner("term-1", "terminal")),
                (20, owner("term-2", "agent")),
            ],
        );
        let rows: Vec<(u32, &str, u32)> = listed
            .iter()
            .map(|entry| (entry.process.pid, entry.owner.id.as_str(), entry.depth))
            .collect();
        // Roots, the agent behind its shim, console hosts and strangers are
        // all absent. What remains is the work, parents before children.
        assert_eq!(
            rows,
            vec![
                (11, "term-1", 0),
                (13, "term-1", 1),
                (22, "term-2", 0),
                (23, "term-2", 1),
            ]
        );
    }

    #[test]
    fn owned_processes_keep_nested_threads_apart_and_survive_cycles() {
        let process = |pid: u32, ppid: u32| ProcessInfo {
            pid,
            ppid,
            name: "worker".into(),
        };
        // 30 and 31 point at each other; 12 is a second thread started from
        // inside the first.
        let processes = [
            process(11, 10),
            process(12, 11),
            process(13, 12),
            process(30, 31),
            process(31, 30),
        ];
        let owner = |id: &str| Owner {
            id: id.into(),
            kind: "terminal",
        };
        let listed = owned_processes(
            &processes,
            vec![(10, owner("outer")), (12, owner("inner")), (30, owner("loop"))],
        );
        let rows: Vec<(u32, &str)> = listed
            .iter()
            .map(|entry| (entry.process.pid, entry.owner.id.as_str()))
            .collect();
        assert_eq!(rows, vec![(13, "inner"), (31, "loop"), (11, "outer")]);
    }

    #[test]
    fn ownership_preserves_nested_managed_roots_and_terminates_on_cycles() {
        let processes = [
            ProcessInfo {
                pid: 11,
                ppid: 10,
                name: "agent".into(),
            },
            ProcessInfo {
                pid: 12,
                ppid: 11,
                name: "node".into(),
            },
            ProcessInfo {
                pid: 10,
                ppid: 12,
                name: "shell".into(),
            },
            ProcessInfo {
                pid: 90,
                ppid: 91,
                name: "unmanaged".into(),
            },
            ProcessInfo {
                pid: 91,
                ppid: 90,
                name: "unmanaged".into(),
            },
        ];
        let owners = managed_tree_from_roots(
            processes.to_vec(),
            vec![
                (
                    10,
                    Owner {
                        id: "terminal".into(),
                        kind: "terminal",
                    },
                ),
                (
                    11,
                    Owner {
                        id: "agent".into(),
                        kind: "agent",
                    },
                ),
            ],
            |_, _| true,
        )
        .owners;
        assert_eq!(owners[&10].id, "terminal");
        assert_eq!(owners[&11].id, "agent");
        assert_eq!(owners[&12].id, "agent");
        assert!(!owners.contains_key(&90));
        assert!(!owners.contains_key(&91));
    }

    #[test]
    fn hides_antigravity_cli_internal_listeners() {
        assert!(is_internal_cli_listener("agy.exe"));
        assert!(is_internal_cli_listener("AGY.EXE"));
        assert!(is_internal_cli_listener("antigravity"));
        assert!(is_internal_cli_listener("antigravity-cli"));
        assert!(is_internal_cli_listener("cli-proxy-api.exe"));
        assert!(!is_internal_cli_listener("node.exe"));
        assert!(!is_internal_cli_listener("python"));
    }
}
