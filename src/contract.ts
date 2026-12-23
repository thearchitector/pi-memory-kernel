import type { ArtifactHit, ArtifactSearch } from "./artifacts.js";
import type { Origin, Source } from "./source.js";
import type { FailureCode } from "./worker.js";
export type Piece = {
  id: string;
  part: number;
  pos: number;
  text: string;
  digest: string;
  role: string;
  omission?: Source["omission"] | null;
};
export type Hit = Piece & { rank?: number };
export type Ref = Pick<Piece, "id" | "part" | "digest">;
export type Kind =
  | "task"
  | "hypothesis"
  | "obligation"
  | "belief"
  | "decision"
  | "result"
  | "lesson"
  | "entity";
export type Status = "proposed" | "supported" | "contradicted" | "superseded" | "resolved" | "stale";
export type RecordVersion = {
  id: string;
  rev: string;
  prior?: string;
  kind: Kind;
  statement: string;
  conditions?: string;
  implication?: string;
  reopenWhen?: string;
  topics: string[];
  status: Status;
  evidence: Ref[];
  project?: { snapshot: string; refs: Ref[]; neighborhood: string };
  deps: string[];
  operation: string;
  job: string;
  authority: "inferred";
};
export type Job = {
  key: string;
  generation: number;
  prev: string;
  start: number;
  end: number;
  cutoff: string;
  epoch: string;
  model: string;
  attempt: number;
};
export type Checkpoint = { key: string; leaf: string; kept: string; summary: string; confirmed?: string };
export type Search = {
  query?: string;
  phrase?: boolean;
  // Host-only filters, applied before ranking/pagination.
  omitId?: string;
  omitFirst?: string;
  historical?: boolean;
  afterEntryId?: string;
  limit: number;
  offset?: number;
  ids?: string[];
  frontier?: boolean;
  pins?: boolean;
  topic?: string;
};
export interface MemoryStore {
  readonly session: string;
  readonly generation: number;
  readonly leaf: string | null;
  readonly epoch: string;
  readonly policy: number;
  readonly frontierRevision: number;
  observationKey(): string;
  origin(id: string): Origin | undefined;
  append(s: Source): void;
  select(id: string | null): void;
  pending(limit: number): Piece[];
  focus(): Piece[];
  recent(limit: number, offset: number, omitId?: string): Piece[];
  preceding(id: string): string[];
  anchors(limit: number, offset?: number): Piece[];
  anchorRuns(limit: number): (Piece & { repeats: number })[];
  evidence(id: string, part?: number, digest?: string): Piece | undefined;
  search(opts: Search): Hit[];
  disposition(piece: Piece): { record: string; revision: string; status: string; update: Piece } | undefined;
  artifacts(opts: ArtifactSearch): ArtifactHit[];
  artifactKeys(cues: string[]): string[];
  boundaries(limit: number, offset: number): string[];
  records(opts: Search): RecordVersion[];
  history(id: string, offset?: number): RecordVersion[];
  dependencies(id: string, limit: number): RecordVersion[];
  topics(limit: number, offset?: number): string[];
  pinned(id: string): boolean;
  pin(id: string, on: boolean): void;
  begin(parts: Piece[], model: string): Job;
  apply(job: Job, parts: Piece[], changes: RecordVersion[]): void;
  fail(job: Job, code: FailureCode): void;
  saveCheckpoint(cp: Checkpoint): void;
  checkpoint(): Checkpoint | undefined;
  cancel(key: string): void;
  stats(): Record<string, number | string | null>;
  close(): void;
}
