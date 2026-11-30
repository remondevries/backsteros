import type { ReactNode } from "react";
import { type TaskAgentCandidate } from "@backsteros/ui";

export type TaskShellWorkspaceAgentsApi = {
  /**
   * Optional kickoff — omit so TaskAgentsPanel shows
   * "Starting agents from a task is coming soon".
   */
  onSelectAgent?: (candidate: TaskAgentCandidate) => void;
  agentStarted: boolean;
  starting?: boolean;
  error?: string | null;
};

export type TaskShellWorkspaceProps = {
  /** When false, inactive panes tear down heavy views (PTY / chat). */
  active: boolean;
  taskId: string;
  cwd: string | null;
  assigneeName?: string | null;
  linkedCommitShas?: readonly string[] | null;
  /** Agents picker (TaskAgentsPanel). */
  agentsPane: (api: TaskShellWorkspaceAgentsApi) => ReactNode;
};

/**
 * Agent tab body: picker only. Factory runs / Brief accordion removed —
 * Select agent stays unwired ("coming soon") until a non-factory flow lands.
 */
export function TaskShellWorkspace({
  agentsPane,
}: TaskShellWorkspaceProps) {
  return (
    <div className="task-shell-workspace is-agents-only">
      <div className="task-shell-workspace__pane task-shell-workspace__pane--agents">
        {agentsPane({
          agentStarted: false,
        })}
      </div>
    </div>
  );
}
