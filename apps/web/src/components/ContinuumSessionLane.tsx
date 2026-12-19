import React from "react";
import { groupPersonaSessions } from "../services/continuumGrouping";
import type { PersonaRow, SessionRow } from "./KlankerList";

interface ContinuumSessionLaneProps {
  ws: string;
  persona: PersonaRow;
  rows: SessionRow[];
  sortRows: (rows: SessionRow[]) => SessionRow[];
  renderSession: (ws: string, persona: PersonaRow, row: SessionRow, groupIds: string[]) => React.ReactNode;
}

/** On-demand grouped session lane. Keeping this behind lazy() matters: the
 *  default flat sidebar never pays the grouping/bundle cost. */
export function ContinuumSessionLane({ ws, persona, rows, sortRows, renderSession }: ContinuumSessionLaneProps) {
  const grouped = groupPersonaSessions(rows, true);
  const missions = sortRows(grouped.missions);
  const missionIds = missions.map((row) => row.chatId);
  return (
    <>
      {grouped.continuum && (
        <div data-testid="continuum-primary" data-continuum-primary="true">
          {renderSession(ws, persona, grouped.continuum, missionIds)}
        </div>
      )}
      {missions.length > 0 && (
        <details data-testid="missions-group" className="flex flex-col gap-0.5">
          <summary data-testid="missions-toggle" className="cursor-pointer select-none rounded-md px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-ink-dim hover:bg-hover hover:text-ink-primary">
            Missions ({missions.length})
          </summary>
          {missions.map((row) => renderSession(ws, persona, row, missionIds))}
        </details>
      )}
    </>
  );
}

export default ContinuumSessionLane;
