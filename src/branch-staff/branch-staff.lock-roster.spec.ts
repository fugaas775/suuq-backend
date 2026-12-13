import { BranchStaffService } from './branch-staff.service';

/* The names on a school's lock screen (owner 2026-12-13: the tiles were "not
   aligned with the staff" — a login called "Teacher X" belonged to the
   teacher the staff list calls Khaalid). */
describe('BranchStaffService.findStylistRoster — a school’s lock screen', () => {
  const login = (
    userId: number,
    displayName: string,
    pin = true,
    lane = 'SCHOOL_TEACHER',
  ) => ({
    userId,
    posExperienceProfileCode: lane,
    unlockPinHash: pin ? 'hash' : null,
    user: { id: userId, displayName, posUsername: `u${userId}` },
  });
  const run = (
    assignments: any[],
    staff: any[] | Error,
    lanes = ['SCHOOL_TEACHER'],
  ) =>
    BranchStaffService.prototype.findStylistRoster.call(
      {
        assignmentsRepository: {
          find: async () => assignments,
          manager: {
            query: async () => {
              if (staff instanceof Error) throw staff;
              return staff;
            },
          },
        },
      } as any,
      115,
      lanes,
    );

  it('names each tile as the staff list does, and keeps the PIN flag', async () => {
    const out = await run(
      [
        login(1, 'Teacher X'),
        login(2, 'Ahmed Idris'),
        login(3, 'Kaamilo', false),
      ],
      [
        { userId: 1, fullName: 'Khaalid', status: 'ACTIVE' },
        { userId: 2, fullName: 'Ahmed Idris', status: 'ACTIVE' },
      ],
    );
    expect(out.map((r) => [r.userId, r.displayName, r.hasPin])).toEqual([
      [1, 'Khaalid', true],
      [2, 'Ahmed Idris', true],
      // Joined to nobody on the staff list: the login's own name, as before.
      [3, 'Kaamilo', false],
    ]);
  });

  it('gives no tile to a login whose staff record is marked as left', async () => {
    const out = await run(
      [login(1, 'Old Teacher'), login(2, 'Back Again')],
      [
        { userId: 1, fullName: 'Old Teacher', status: 'INACTIVE' },
        // Left once, re-hired: the active row wins.
        { userId: 2, fullName: 'Back Again', status: 'INACTIVE' },
        { userId: 2, fullName: 'Back Again', status: 'ACTIVE' },
      ],
    );
    expect(out.map((r) => r.displayName)).toEqual(['Back Again']);
  });

  it('still lists the logins when the staff list cannot be read', async () => {
    const out = await run([login(1, 'Teacher X')], new Error('db'));
    expect(out.map((r) => r.displayName)).toEqual(['Teacher X']);
  });

  it('leaves a café’s waiters under the names their tickets carry', async () => {
    const out = await run(
      [login(1, 'Waiter Login', true, 'QSR_WAITER')],
      [{ userId: 1, fullName: 'Payroll Name', status: 'INACTIVE' }],
      ['QSR_WAITER'],
    );
    expect(out.map((r) => r.displayName)).toEqual(['Waiter Login']);
  });
});
