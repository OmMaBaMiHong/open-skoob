/** A work team references existing Agent identities; it does not create another Bot identity. */
export interface WorkTeamMember {
  agentUid: string;
  role: string;
}

export interface WorkTeamBinding {
  kind: string;
  id: string;
}

export interface WorkTeam {
  id: string;
  ownerId: string;
  sessionId: string;
  title: string;
  objective: string;
  binding: WorkTeamBinding | null;
  members: WorkTeamMember[];
  createdAt: string;
  updatedAt: string;
}

export type WorkTeamTaskStatus = "queued" | "running" | "completed" | "needs_input" | "failed" | "cancelled";
export type WorkTeamTaskFinishStatus = Exclude<WorkTeamTaskStatus, "queued" | "running">;

export interface WorkTeamTask {
  id: string;
  ownerId: string;
  teamId: string;
  agentUid: string;
  instruction: string;
  requestKey: string;
  status: WorkTeamTaskStatus;
  childSessionId: string | null;
  childRunId: string | null;
  summary: string;
  result: unknown;
  artifacts: unknown[];
  /** Frozen parent input for queued-task recovery; not another Agent profile or memory. */
  context: unknown;
  createdAt: string;
  updatedAt: string;
}

export type WorkTeamMessageKind = "user" | "assignment" | "report" | "system";

export interface WorkTeamMessage {
  id: string;
  ownerId: string;
  teamId: string;
  taskId: string | null;
  agentUid: string | null;
  kind: WorkTeamMessageKind;
  content: string;
  metadata: unknown;
  createdAt: string;
}

export interface EnsureWorkTeamInput {
  sessionId: string;
  title: string;
  objective: string;
  /** Omitted preserves an existing team's binding; null explicitly clears it. */
  binding?: WorkTeamBinding | null;
  members: WorkTeamMember[];
}

export interface CreateWorkTeamTaskInput {
  teamId: string;
  agentUid: string;
  instruction: string;
  requestKey: string;
  context?: unknown;
}

export interface FinishWorkTeamTaskInput {
  status: WorkTeamTaskFinishStatus;
  summary: string;
  result: unknown;
  artifacts: unknown[];
}

export interface AppendWorkTeamMessageInput {
  teamId: string;
  taskId?: string | null;
  agentUid?: string | null;
  kind: WorkTeamMessageKind;
  content: string;
  metadata?: unknown;
}
