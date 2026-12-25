import { useId } from "react";
import type { Point } from "../../../lib/agents/subagentMap";
import type { SubagentSummary } from "../../../lib/agents/subagents";
import type { AgentSessionState } from "../../../lib/agents/types";
import { AgentProviderIcon } from "../AgentProviderIcon";

const tones = ["#93d4be", "#ccafff", "#f5be84", "#91c9f8", "#f39da9", "#c2d880", "#e9a6e0", "#7fd8e2", "#d8c49a"];

export function agentTone(index: number) {
  return index < 0 ? "var(--map-project)" : tones[index % tones.length];
}

// Paired leaves form a distinct rosette for each worker.
function Rosette({ index }: { index: number }) {
  const petals = 3 + index % 5;
  return <g className="desk-rosette">
    {Array.from({ length: petals }, (_, i) =>
      <path key={i} transform={"rotate(" + (360 * i / petals + index * 17) + ")"}
        d="M0-1C-5-5-5-11 0-15C5-11 5-5 0-1Z" opacity={1 - i * 0.52 / petals} />)}
  </g>;
}

// Isometric projection: u runs down and right, v down and left, z up.
function iso(u: number, v: number, z = 0): Point {
  return { x: Math.round((u - v) * 8.66) / 10, y: Math.round((u + v) * 5 - z * 10) / 10 };
}
const face = (...corners: [number, number, number?][]) => corners.map(([u, v, z], i) => {
  const p = iso(u, v, z);
  return (i ? "L" : "M") + p.x + " " + p.y;
}).join("") + "Z";

type Corner = [u: number, v: number, z: number];
function Box({ from: [u0, v0, z0], to: [u1, v1, z1], kind }: { from: Corner; to: Corner; kind: string }) {
  return <g className={"desk-box is-" + kind}>
    <path d={face([u0, v1, z0], [u1, v1, z0], [u1, v1, z1], [u0, v1, z1])} />
    <path d={face([u1, v0, z0], [u1, v1, z0], [u1, v1, z1], [u1, v0, z1])} />
    <path d={face([u0, v0, z1], [u1, v0, z1], [u1, v1, z1], [u0, v1, z1])} />
  </g>;
}

// A strip of light as wide as the rug. It crosses the rug without ever leaving
// it, and its gradient runs square to the long edges so both of them are soft.
const SHEEN = 44;
const sheen = face([-52, -52], [-52 + SHEEN, -52], [-52 + SHEEN, 52], [-52, 52]);
const sheenFrom = iso(-52, 0);
const sheenTo = { x: sheenFrom.x + SHEEN * 0.433, y: sheenFrom.y + SHEEN * 0.75 };

const seat = iso(-2, -26);
/** Middle of the seated agent's head, measured from the floor under the desk. */
export const DESK_HEAD: Point = { x: seat.x, y: seat.y - 62 };
export const DESK_HEAD_RADIUS = 20;

const marks: Record<string, string> = {
  done: "M-4.5 0-1 3.5 5-3.5",
  error: "M0-5V1M0 5v.1",
  unknown: "M-3-2.5Q-3-5.5 0-5.5T3-2.5Q3-.5 0 .8V2M0 5.5v.1",
};

/** An agent at work: seated when started, laptop open and light crossing the rug while running, paper piling up per step. */
export function AgentDesk({ index, worker, session, status, pile }: {
  /** Position in the fleet, or -1 for the lead. */
  index: number;
  worker?: SubagentSummary;
  session: AgentSessionState;
  status: string;
  /** Height of the paper stack, from 0 to 1. */
  pile: number;
}) {
  const open = status !== "pending" && status !== "done";
  const light = useId();
  return <g className="desk" data-state={status}><g className="desk-body">
    {!worker && <Box kind="podium" from={[-60, -60, -9]} to={[60, 60, 0]} />}
    <path className="desk-rug" d={face([-52, -52], [52, -52], [52, 52], [-52, 52])} />
    {status === "running" && <>
      <linearGradient id={light} gradientUnits="userSpaceOnUse" x1={sheenFrom.x} y1={sheenFrom.y} x2={sheenTo.x} y2={sheenTo.y}>
        <stop stopColor="currentColor" stopOpacity={0} /><stop offset={0.5} stopColor="currentColor" />
        <stop offset={1} stopColor="currentColor" stopOpacity={0} />
      </linearGradient>
      <path className="desk-shimmer" d={sheen} fill={"url(#" + light + ")"} />
    </>}
    <Box kind="chair" from={[-14, -40, 0]} to={[12, -16, 14]} />
    {status === "pending" ? <Box kind="chair" from={[-14, -44, 0]} to={[12, -40, 40]} /> :
      <g transform={"translate(" + seat.x + " " + seat.y + ")"}><g className="desk-person">
        <path d="M-19-12C-20-36-15-48 0-48S20-36 19-12Z" />
        <circle cy={-62} r={DESK_HEAD_RADIUS} />
        {worker ? <g transform="translate(0 -62) scale(.95)"><Rosette index={index} /></g> :
          <foreignObject x={-14} y={-76} width={28} height={28}>
            <AgentProviderIcon agent={session.agent} program={session.program} /></foreignObject>}
      </g></g>}
    <Box kind="leg" from={[-46, -4, 0]} to={[-42, 30, 27]} />
    <Box kind="leg" from={[42, -4, 0]} to={[46, 30, 27]} />
    <Box kind="board" from={[-48, -6, 27]} to={[48, 32, 31]} />
    {pile > 0 && <Box kind="paper" from={[25, 5, 31]} to={[39, 23, 34 + 23 * pile]} />}
    <Box kind="laptop" from={[-18, 0, 31]} to={[14, 20, 33]} />
    {open && <path className="desk-lid" d={face([-18, 20, 33], [14, 20, 33], [14, 25, 55], [-18, 25, 55])} />}
    </g>
    {marks[status] && <g transform="translate(-36 -6)" className="desk-mark"><circle r={10} /><path d={marks[status]} /></g>}
  </g>;
}
