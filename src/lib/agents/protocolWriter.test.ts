import { describe, expect, test } from "bun:test";
import { ProtocolWriter } from "./protocolWriter";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const rpc = (id: number) => ({ id, method: "turn/start", params: { input: `message-${id}` } });

describe("ordered protocol writer", () => {
  test("keeps FIFO order while the first native write is pending", async () => {
    const blocked = deferred();
    const writes: unknown[] = [];
    const writer = new ProtocolWriter(async (message) => {
      writes.push(message);
      if (writes.length === 1) await blocked.promise;
    }, () => { throw new Error("unexpected failure"); });
    const first = writer.send(rpc(1));
    const second = writer.send(rpc(2));
    const third = writer.send(rpc(3));
    expect(writes).toEqual([rpc(1)]);
    blocked.resolve();
    await Promise.all([first, second, third]);
    expect(writes).toEqual([rpc(1), rpc(2), rpc(3)]);
    writer.close();
  });

  test("cancels an unsent request so a late write cannot deliver it", async () => {
    const blocked = deferred();
    const writes: unknown[] = [];
    const writer = new ProtocolWriter(async (message) => {
      writes.push(message);
      if (writes.length === 1) await blocked.promise;
    }, () => {});
    const first = writer.send(rpc(1));
    const second = writer.send(rpc(2));
    const third = writer.send(rpc(3));
    expect(writer.cancel(1)).toBe(false);
    expect(writer.cancel(2)).toBe(true);
    await expect(second).rejects.toMatchObject({ code: "duckweed_send_cancelled" });
    blocked.resolve();
    await Promise.all([first, third]);
    expect(writes).toEqual([rpc(1), rpc(3)]);
    writer.close();
  });

  test("a deadline rejects the blocked write and discards all later messages", async () => {
    const blocked = deferred();
    const writes: unknown[] = [];
    const failures: unknown[] = [];
    const writer = new ProtocolWriter(async (message) => {
      writes.push(message);
      await blocked.promise;
    }, (error) => failures.push(error), 20);
    const first = writer.send(rpc(1));
    const second = writer.send(rpc(2));
    await expect(first).rejects.toMatchObject({ code: "duckweed_send_timeout" });
    await expect(second).rejects.toMatchObject({ code: "duckweed_send_timeout" });
    blocked.resolve();
    await Promise.resolve();
    await expect(writer.send(rpc(3))).rejects.toMatchObject({ code: "duckweed_send_timeout" });
    expect(writes).toEqual([rpc(1)]);
    expect(failures).toHaveLength(1);
  });

  test("a failed write rejects the backlog without trying to send it", async () => {
    const blocked = deferred();
    const writes: unknown[] = [];
    const failures: unknown[] = [];
    const writer = new ProtocolWriter((message) => {
      writes.push(message);
      return blocked.promise;
    }, (error) => failures.push(error));
    const first = writer.send(rpc(1));
    const second = writer.send(rpc(2));
    blocked.reject(new Error("The pipe is closed."));
    await expect(first).rejects.toMatchObject({ code: "duckweed_send_failed", message: expect.stringContaining("The pipe is closed.") });
    await expect(second).rejects.toMatchObject({ code: "duckweed_send_failed" });
    expect(writes).toEqual([rpc(1)]);
    expect(failures).toHaveLength(1);
  });


  test.each([
    "IO error: O pipe est? sendo fechado. (os error 232)",
    "IO error: The pipe has been ended. (os error 109)",
    "duckweed_connection_closed: WebSocket protocol error: Connection reset without closing handshake",
  ])("classifies a closed connection without depending on the OS language: %s", async (detail) => {
    const failures: unknown[] = [];
    const writer = new ProtocolWriter(async () => { throw new Error(detail); }, (error) => failures.push(error));
    await expect(writer.send(rpc(1))).rejects.toMatchObject({ code: "duckweed_connection_closed" });
    expect(failures).toHaveLength(1);
    expect(writer.failure?.message).not.toContain("duckweed_connection_closed:");
  });

  test("provider replies can release a write whose IPC callback was lost", async () => {
    const blocked = deferred();
    const writes: unknown[] = [];
    const failures: unknown[] = [];
    const writer = new ProtocolWriter(async (message) => {
      writes.push(message);
      if (writes.length === 1) await blocked.promise;
    }, (error) => failures.push(error), 20);
    const first = writer.send(rpc(1));
    const second = writer.send(rpc(2));
    writer.acknowledge(2);
    expect(writes).toEqual([rpc(1)]);
    writer.acknowledge(1);
    await Promise.all([first, second]);
    blocked.reject(new Error("A late IPC error"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(writes).toEqual([rpc(1), rpc(2)]);
    expect(failures).toEqual([]);
    writer.close();
  });

  test("every write carries a larger ticket than the one before", async () => {
    const tickets: number[] = [];
    const writer = new ProtocolWriter(async (_message, ticket) => { tickets.push(ticket); }, () => {});
    await Promise.all([writer.send(rpc(1)), writer.send(rpc(2)), writer.send(rpc(3))]);
    expect(tickets).toHaveLength(3);
    expect(tickets[1]).toBeGreaterThan(tickets[0]);
    expect(tickets[2]).toBeGreaterThan(tickets[1]);
    writer.close();
  });

  test("an overdue reply does not end the connection while the host cannot answer", async () => {
    const blocked = deferred();
    const failures: unknown[] = [];
    const asked: number[] = [];
    const writer = new ProtocolWriter(
      () => blocked.promise,
      (error) => failures.push(error),
      10,
      // A frozen host leaves this question unanswered as well.
      (ticket) => { asked.push(ticket); return new Promise<boolean>(() => {}); },
      10,
    );
    const first = writer.send(rpc(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(asked.length).toBeGreaterThan(1);
    expect(new Set(asked).size).toBe(1);
    expect(failures).toEqual([]);
    expect(writer.failure).toBeNull();
    blocked.resolve();
    await first;
    writer.close();
  });

  test("a lost confirmation is probed again without replaying the message", async () => {
    const writes: unknown[] = [];
    const failures: unknown[] = [];
    let stale!: (answer: boolean) => void;
    const writer = new ProtocolWriter(
      (message) => {
        writes.push(message);
        return writes.length === 1 ? new Promise<void>(() => {}) : Promise.resolve();
      },
      error => failures.push(error),
      10,
      async (_, __, probe) => {
        if (probe === 1) return false;
        if (probe === 2) return new Promise<boolean>(resolve => { stale = resolve; });
        stale(false);
        return true;
      },
      5,
    );
    await Promise.all([writer.send(rpc(1)), writer.send(rpc(2))]);
    expect(writes).toEqual([rpc(1), rpc(2)]);
    expect(failures).toEqual([]);
    writer.close();
  });

  test("a write the host confirms is released although its reply never arrived", async () => {
    const writes: unknown[] = [];
    const failures: unknown[] = [];
    const delivered = new Set<number>();
    const writer = new ProtocolWriter(
      (message, ticket) => {
        writes.push(message);
        delivered.add(ticket);
        return writes.length === 1 ? new Promise<void>(() => {}) : Promise.resolve();
      },
      (error) => failures.push(error),
      10,
      async (ticket) => delivered.has(ticket),
      10,
    );
    await Promise.all([writer.send(rpc(1)), writer.send(rpc(2))]);
    expect(writes).toEqual([rpc(1), rpc(2)]);
    expect(failures).toEqual([]);
    writer.close();
  });

  test("a host that only runs the write after its stall keeps the connection", async () => {
    const failures: unknown[] = [];
    let checks = 0;
    const writer = new ProtocolWriter(
      () => new Promise<void>(() => {}),
      (error) => failures.push(error),
      10,
      async () => ++checks > 1,
      10,
    );
    await writer.send(rpc(1));
    expect(checks).toBe(2);
    expect(failures).toEqual([]);
    writer.close();
  });

  test("the connection ends once a responsive host twice reports the write undelivered", async () => {
    const failures: unknown[] = [];
    let checks = 0;
    const writer = new ProtocolWriter(
      () => new Promise<void>(() => {}),
      (error) => failures.push(error),
      10,
      async () => { checks += 1; return false; },
      10,
    );
    const first = writer.send(rpc(1));
    const second = writer.send(rpc(2));
    await expect(first).rejects.toMatchObject({ code: "duckweed_send_timeout" });
    await expect(second).rejects.toMatchObject({ code: "duckweed_send_timeout" });
    expect(checks).toBe(2);
    expect(failures).toHaveLength(1);
  });

  test("a failed delivery check is asked again instead of ending the connection", async () => {
    const failures: unknown[] = [];
    let checks = 0;
    const writer = new ProtocolWriter(
      () => new Promise<void>(() => {}),
      (error) => failures.push(error),
      10,
      async () => {
        checks += 1;
        if (checks === 1) throw new Error("The host did not answer.");
        return true;
      },
      10,
    );
    await writer.send(rpc(1));
    expect(checks).toBe(2);
    expect(failures).toEqual([]);
    writer.close();
  });

  test("closing rejects retained work and ignores a late native completion", async () => {
    const blocked = deferred();
    const writes: unknown[] = [];
    const writer = new ProtocolWriter((message) => {
      writes.push(message);
      return blocked.promise;
    }, () => { throw new Error("normal closure is not a transport failure"); });
    const first = writer.send(rpc(1));
    const second = writer.send(rpc(2));
    writer.close();
    await expect(first).rejects.toMatchObject({ code: "duckweed_closed" });
    await expect(second).rejects.toMatchObject({ code: "duckweed_closed" });
    blocked.resolve();
    await Promise.resolve();
    expect(writes).toEqual([rpc(1)]);
  });
});
