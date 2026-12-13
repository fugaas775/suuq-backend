import {
  staffAttendanceKeeping,
  staffAttendanceRefusal,
} from './staff-attendance-keeper.policy';

const khader = {
  userId: 2379,
  isActive: true,
  capabilities: ['MANAGE_BRANCH_STAFF', 'KEEP_STAFF_ATTENDANCE'],
  name: 'Khader Ugas Afi',
};
const other = {
  userId: 2378,
  isActive: true,
  capabilities: ['MANAGE_BRANCH_STAFF'],
  name: 'Guuleed',
};

describe('who keeps the staff register (owner 2026-12-13)', () => {
  it('changes nothing at a branch where nobody is named', () => {
    expect(
      staffAttendanceKeeping({
        actorId: 2378,
        ownerIds: [128],
        assignments: [other],
      }),
    ).toEqual({ restricted: false, mine: true, keepers: [] });
  });

  it('lets only the named login write once one is named', () => {
    const assignments = [khader, other];
    expect(
      staffAttendanceKeeping({ actorId: 2379, ownerIds: [128], assignments }),
    ).toEqual({ restricted: true, mine: true, keepers: ['Khader Ugas Afi'] });
    expect(
      staffAttendanceKeeping({ actorId: 2378, ownerIds: [128], assignments })
        .mine,
    ).toBe(false);
    expect(
      staffAttendanceKeeping({ actorId: null, ownerIds: [128], assignments })
        .mine,
    ).toBe(false);
  });

  it('always lets the owner account correct the register', () => {
    expect(
      staffAttendanceKeeping({
        actorId: 128,
        ownerIds: [null, 128],
        assignments: [khader, other],
      }).mine,
    ).toBe(true);
  });

  it('does not count a deactivated login as the keeper', () => {
    expect(
      staffAttendanceKeeping({
        actorId: 2378,
        ownerIds: [128],
        assignments: [{ ...khader, isActive: false }, other],
      }),
    ).toEqual({ restricted: false, mine: true, keepers: [] });
  });

  it('names the keeper in the refusal', () => {
    expect(staffAttendanceRefusal(['Khader Ugas Afi'])).toContain(
      'Only Khader Ugas Afi registers staff attendance',
    );
  });
});
