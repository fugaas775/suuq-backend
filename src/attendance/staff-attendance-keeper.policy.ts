/**
 * Who may write the staff register — the day sheet and the lesson sheet.
 *
 * The role gate on AttendanceStaffController lets every manager of a branch
 * mark who came in. Two schools asked for one named person instead (owner,
 * 2026-12-13: "Only Khader Ugas Afi will register Teacher Attendance in SMAG
 * School"; the director at SMAQ): a register several managers can write is a
 * register nobody answers for.
 *
 * So it is held by name, the way WITHDRAW_STUDENT is: the
 * KEEP_STAFF_ATTENDANCE capability on a login's assignment at that branch.
 * While NO active login at a branch holds it, nothing changes — every manager
 * marks as before, which is every branch that never asked. Once one does, only
 * the holders write, and the business's owner account, who can always put a
 * wrong mark right. Reading the register is not narrowed.
 */
export const KEEP_STAFF_ATTENDANCE_CAPABILITY = 'KEEP_STAFF_ATTENDANCE';

export type KeeperAssignment = {
  userId?: number | null;
  isActive?: boolean | null;
  capabilities?: string[] | null;
  name?: string | null;
};

const holds = (a: KeeperAssignment): boolean =>
  a.isActive !== false &&
  (a.capabilities ?? [])
    .map((c) => String(c).trim().toUpperCase())
    .includes(KEEP_STAFF_ATTENDANCE_CAPABILITY);

/** The active logins at a branch that hold the register, by name. */
export function staffAttendanceKeepers(
  assignments: KeeperAssignment[] | null | undefined,
): KeeperAssignment[] {
  return (assignments ?? []).filter(holds);
}

export function staffAttendanceKeeping({
  actorId,
  ownerIds,
  assignments,
}: {
  actorId: number | null | undefined;
  ownerIds: Array<number | null | undefined>;
  assignments: KeeperAssignment[] | null | undefined;
}): { restricted: boolean; mine: boolean; keepers: string[] } {
  const keepers = staffAttendanceKeepers(assignments);
  const names = keepers
    .map((k) => String(k.name ?? '').trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  if (!keepers.length) return { restricted: false, mine: true, keepers: [] };
  const isOwner =
    actorId != null &&
    ownerIds.some((id) => id != null && Number(id) === Number(actorId));
  const isKeeper =
    actorId != null &&
    keepers.some((k) => Number(k.userId) === Number(actorId));
  return { restricted: true, mine: isOwner || isKeeper, keepers: names };
}

export function staffAttendanceRefusal(keepers: string[]): string {
  const who = keepers.length ? keepers.join(' and ') : 'the named keeper';
  return `Only ${who} registers staff attendance at this branch. Ask them to mark it, or ask the owner to change who keeps the register.`;
}
