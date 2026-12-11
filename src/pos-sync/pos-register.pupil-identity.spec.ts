import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { PosRegisterService } from './pos-register.service';
import { PosRegisterController } from './pos-register.controller';
import {
  PosSuspendedCart,
  PosSuspendedCartStatus,
} from './entities/pos-suspended-cart.entity';
import { Branch } from '../branches/entities/branch.entity';
import { BranchStaffAssignment } from '../branch-staff/entities/branch-staff-assignment.entity';
import { MASK_CHAR } from './school-pupil-identity.policy';

/**
 * A pupil's identity on the folio routes: the Ministry's student number, the
 * National ID FAN, sex and birth. The office writes them and reads the FAN;
 * the fee desk, the logins desk and a teacher are served the FAN masked and
 * echo that mask back on every save — which must neither be refused nor
 * touch the number on file.
 */
const FAN = '6304298217087136';
const MASKED = `${MASK_CHAR.repeat(12)}7136`;
const OWNER_ID = 1863;
const OWNER = { id: OWNER_ID, email: 'owner@x', roles: ['POS_MANAGER'] };
const CASHIER = { id: 2470, email: 'cashier@x', roles: ['POS_OPERATOR'] };
const OFFICE = { id: 2471, email: 'office@x', roles: ['POS_OPERATOR'] };
const cashierRow = {
  role: 'OPERATOR',
  isActive: true,
  permissions: [
    'POST_FEE_CHARGE',
    'SETTLE_FEE_PAYMENT',
    'MANAGE_SCHOOL_LOGINS',
  ],
};
const officeRow = {
  ...cashierRow,
  permissions: [...cashierRow.permissions, 'ENROL_STUDENT'],
};
const stamp = new Date('2026-12-01T08:14:05.123Z');

const identity = {
  schoolNationalStudentNo: 'STU124796195',
  schoolNationalIdFan: FAN,
  schoolSex: 'F',
  schoolBirthDate: '2015-03-04',
};
const pupilRow = (snap: Record<string, unknown> = {}) => ({
  id: 16867,
  branchId: 115,
  status: PosSuspendedCartStatus.SUSPENDED,
  label: '3aad',
  currency: 'ETB',
  total: 2000,
  itemCount: 1,
  metadata: null,
  createdAt: stamp,
  updatedAt: stamp,
  cartSnapshot: {
    serviceFormat: 'SCHOOL',
    hotelGuestName: 'Amina Cali',
    hotelRoomNumber: '3aad',
    cartLines: [{ name: 'Tuition', quantity: 1, unitPrice: 2000 }],
    ...snap,
  } as Record<string, unknown>,
});

function makeService({
  stored = null as any,
  assignment = null as any,
  clash = null as any,
  version = { count: '1', latest: stamp, fans: '0' } as any,
  rows = [] as any[],
} = {}) {
  const qb: any = {
    select: jest.fn(() => qb),
    addSelect: jest.fn(() => qb),
    where: jest.fn(() => qb),
    andWhere: jest.fn(() => qb),
    orderBy: jest.fn(() => qb),
    addOrderBy: jest.fn(() => qb),
    skip: jest.fn(() => qb),
    take: jest.fn(() => qb),
    getOne: jest.fn(async () => clash),
    getRawOne: jest.fn(async () => version),
    getManyAndCount: jest.fn(async () => [rows, rows.length]),
  };
  const carts: any = {
    findOne: jest.fn(async () => stored),
    create: jest.fn((input: any) => input),
    save: jest.fn(async (row: any) => ({ id: 777, ...row, updatedAt: stamp })),
    createQueryBuilder: jest.fn(() => qb),
  };
  const branches: any = {
    findOne: jest.fn(async () => ({ id: 115, ownerId: OWNER_ID })),
  };
  const staff: any = { findOne: jest.fn(async () => assignment) };
  const repos = new Map<any, any>([
    [PosSuspendedCart, carts],
    [Branch, branches],
    [BranchStaffAssignment, staff],
  ]);
  carts.manager = {
    transaction: jest.fn(async (fn: any) =>
      fn({ getRepository: (entity: any) => repos.get(entity) }),
    ),
  };
  const service = new PosRegisterService(
    { findOne: jest.fn() } as any,
    carts,
    branches,
    { dispatchCloseReport: jest.fn() } as any,
    staff,
  );
  const written = () => carts.save.mock.calls[0][0].cartSnapshot;
  return { service, carts, staff, branches, qb, written };
}

describe('PosRegisterService.updateSuspendedCart — a pupil’s identity', () => {
  const patch = (cartSnapshot: Record<string, unknown>) => ({
    branchId: 115,
    cartSnapshot,
  });

  it('a cashier’s fee save echoing the masked FAN is written, and the FAN on file is untouched', async () => {
    const { service, carts, written } = makeService({
      stored: pupilRow(identity),
      assignment: cashierRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({
        ...pupilRow(identity).cartSnapshot,
        schoolNationalIdFan: MASKED,
        partialPaidAmount: 2000,
      }),
      CASHIER,
    );
    expect(carts.save).toHaveBeenCalledTimes(1);
    expect(written().schoolNationalIdFan).toBe(FAN);
    expect(written().partialPaidAmount).toBe(2000);
  });

  it('the echoed mask costs no rights lookup — nothing about the pupil moved', async () => {
    const { service, staff } = makeService({
      stored: pupilRow(identity),
      assignment: cashierRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({
        ...pupilRow(identity).cartSnapshot,
        schoolNationalIdFan: MASKED,
      }),
      CASHIER,
    );
    expect(staff.findOne).not.toHaveBeenCalled();
  });

  it('a mask from the office is the stored number too — and a mask over nothing is nothing', async () => {
    const office = makeService({
      stored: pupilRow(identity),
      assignment: officeRow,
    });
    await office.service.updateSuspendedCart(
      16867,
      patch({
        ...pupilRow(identity).cartSnapshot,
        schoolNationalIdFan: '************7136',
      }),
      OFFICE,
    );
    expect(office.written().schoolNationalIdFan).toBe(FAN);

    const none = makeService({ stored: pupilRow(), assignment: cashierRow });
    await none.service.updateSuspendedCart(
      16867,
      patch({ ...pupilRow().cartSnapshot, schoolNationalIdFan: MASKED }),
      CASHIER,
    );
    expect(none.written()).not.toHaveProperty('schoolNationalIdFan');
  });

  it('refuses the cashier a CHANGE to an identity field — 403, nothing written', async () => {
    const { service, carts } = makeService({
      stored: pupilRow(identity),
      assignment: cashierRow,
    });
    const err = await service
      .updateSuspendedCart(
        16867,
        patch({
          ...pupilRow(identity).cartSnapshot,
          schoolNationalIdFan: '1111222233334444',
          schoolSex: 'M',
        }),
        CASHIER,
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse().details.fields).toEqual([
      'schoolNationalIdFan',
      'schoolSex',
    ]);
    expect(err.getResponse().message).toContain('National ID number, sex');
    expect(carts.save).not.toHaveBeenCalled();
  });

  it('keeps a blank the cashier filled in blank', async () => {
    const { service, written } = makeService({
      stored: pupilRow(),
      assignment: cashierRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({ ...pupilRow().cartSnapshot, schoolNationalIdFan: FAN }),
      CASHIER,
    );
    expect(written()).not.toHaveProperty('schoolNationalIdFan');
  });

  it('the office’s save from a till that knows none of the fields keeps all five', async () => {
    const onFile = { ...identity, schoolBirthYear: 2015 };
    const { service, written } = makeService({
      stored: pupilRow(onFile),
      assignment: officeRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({ ...pupilRow().cartSnapshot, hotelGuestName: 'Amina Cali Xasan' }),
      OFFICE,
    );
    expect(written()).toMatchObject({
      ...onFile,
      hotelGuestName: 'Amina Cali Xasan',
    });
  });

  it('the owner’s too, and without a lookup: nothing about the pupil moved', async () => {
    const { service, written, staff } = makeService({
      stored: pupilRow(identity),
    });
    await service.updateSuspendedCart(
      16867,
      patch({ ...pupilRow().cartSnapshot, paid: true }),
      OWNER,
    );
    expect(written()).toMatchObject(identity);
    expect(staff.findOne).not.toHaveBeenCalled();
  });

  it('an explicit null or blank from the office clears one', async () => {
    const { service, written } = makeService({
      stored: pupilRow(identity),
      assignment: officeRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({
        ...pupilRow().cartSnapshot,
        schoolNationalIdFan: null,
        schoolSex: '',
      }),
      OFFICE,
    );
    expect(written().schoolNationalIdFan).toBeNull();
    expect(written().schoolSex).toBe('');
    // The two that were left out are kept.
    expect(written().schoolNationalStudentNo).toBe('STU124796195');
    expect(written().schoolBirthDate).toBe('2015-03-04');
  });

  it('does not put the stored year of birth back beside a date the office sent', async () => {
    const { service, written } = makeService({
      stored: pupilRow({ schoolBirthYear: 2015 }),
      assignment: officeRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({ ...pupilRow().cartSnapshot, schoolBirthDate: '2015-03-04' }),
      OFFICE,
    );
    expect(written().schoolBirthDate).toBe('2015-03-04');
    expect(written()).not.toHaveProperty('schoolBirthYear');
  });

  it('stores what the office typed in its one spelling', async () => {
    const { service, written } = makeService({
      stored: pupilRow(),
      assignment: officeRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({
        ...pupilRow().cartSnapshot,
        schoolNationalStudentNo: ' stu 124796195',
        schoolNationalIdFan: '6304 2982 1708 7136',
        schoolSex: 'f',
        schoolBirthDate: '2015-03-04T00:00:00.000Z',
        schoolBirthYear: '2015',
      }),
      OFFICE,
    );
    expect(written()).toMatchObject({ ...identity, schoolBirthYear: 2015 });
  });

  it('refuses the office a malformed value, in a clerk’s words — 400, nothing written', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { schoolNationalIdFan: '12345' },
        'The National ID FAN must be 16 digits.',
      ],
      [
        { schoolNationalStudentNo: '124796195' },
        'The national student number must be STU followed by digits, like STU124796195.',
      ],
      [{ schoolSex: 'X' }, 'Sex must be Male or Female.'],
      [
        { schoolBirthDate: '2015-02-30' },
        'The date of birth is not a real date.',
      ],
      [
        { schoolBirthDate: '2999-01-01' },
        'The date of birth cannot be in the future.',
      ],
    ];
    for (const [fields, message] of cases) {
      const { service, carts } = makeService({
        stored: pupilRow(),
        assignment: officeRow,
      });
      const err = await service
        .updateSuspendedCart(
          16867,
          patch({ ...pupilRow().cartSnapshot, ...fields }),
          OFFICE,
        )
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe(message);
      expect(carts.save).not.toHaveBeenCalled();
    }
  });

  it('never refuses a fee save for a malformed value already on file', async () => {
    const onFile = { schoolNationalIdFan: '12345', schoolSex: 'X' };
    const { service, carts } = makeService({
      stored: pupilRow(onFile),
      assignment: cashierRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({ ...pupilRow(onFile).cartSnapshot, partialPaidAmount: 500 }),
      CASHIER,
    );
    expect(carts.save).toHaveBeenCalledTimes(1);
  });

  it('refuses a FAN already on the live roll, showing its last four digits only', async () => {
    const { service, carts, qb } = makeService({
      stored: pupilRow(),
      assignment: officeRow,
      clash: {
        id: 25383,
        cartSnapshot: {
          hotelGuestName: 'Ansal Cumar',
          hotelRoomNumber: '5aad',
        },
      },
    });
    const err = await service
      .updateSuspendedCart(
        16867,
        patch({ ...pupilRow().cartSnapshot, schoolNationalIdFan: FAN }),
        OFFICE,
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(
      'National ID FAN ending 7136 is already on the roll — Ansal Cumar in 5aad (record #25383). Open that record instead of enrolling them again.',
    );
    expect(err.message).not.toContain(FAN);
    expect(carts.save).not.toHaveBeenCalled();
    // Compared digits-only, and never against the row being saved.
    const bound = qb.andWhere.mock.calls.find(
      (c: any[]) =>
        typeof c[0] === 'string' && c[0].includes('schoolNationalIdFan'),
    );
    expect(bound[0]).toContain(`'\\D', '', 'g')`);
    expect(bound[1]).toEqual({ nationalIdFan: FAN });
    expect(qb.andWhere).toHaveBeenCalledWith('c.id <> :exceptId', {
      exceptId: 16867,
    });
  });

  it('refuses a national student number already on the live roll', async () => {
    const { service, qb } = makeService({
      stored: pupilRow(),
      assignment: officeRow,
      clash: { id: 25383, cartSnapshot: { hotelGuestName: 'Ansal Cumar' } },
    });
    await expect(
      service.updateSuspendedCart(
        16867,
        patch({
          ...pupilRow().cartSnapshot,
          schoolNationalStudentNo: 'stu 124796195',
        }),
        OFFICE,
      ),
    ).rejects.toThrow(
      'National student no. STU124796195 is already on the roll — Ansal Cumar (record #25383). Open that record instead of enrolling them again.',
    );
    const bound = qb.andWhere.mock.calls.find(
      (c: any[]) =>
        typeof c[0] === 'string' && c[0].includes('schoolNationalStudentNo'),
    );
    expect(bound[0]).toContain(`'\\s', '', 'g'))`);
    expect(bound[1]).toEqual({ nationalStudentNo: 'STU124796195' });
  });

  it('asks the roll nothing for a pupil with none of the three numbers', async () => {
    const { service, carts } = makeService({
      stored: pupilRow({ schoolSex: 'F' }),
      assignment: cashierRow,
    });
    await service.updateSuspendedCart(
      16867,
      patch({ ...pupilRow({ schoolSex: 'F' }).cartSnapshot, paid: true }),
      CASHIER,
    );
    expect(carts.createQueryBuilder).not.toHaveBeenCalled();
    expect(carts.save).toHaveBeenCalledTimes(1);
  });

  it('answers a stale write with the row as THIS reader may see it', async () => {
    const stale = (assignment: any, actor: any) =>
      makeService({ stored: pupilRow(identity), assignment })
        .service.updateSuspendedCart(
          16867,
          {
            branchId: 115,
            total: 1,
            expectedUpdatedAt: '2026-01-01T00:00:00Z',
          },
          actor,
        )
        .catch((e) => e);
    const cashier = await stale(cashierRow, CASHIER);
    expect(cashier).toBeInstanceOf(ConflictException);
    expect(
      cashier.getResponse().details.current.cartSnapshot.schoolNationalIdFan,
    ).toBe(MASKED);
    const office = await stale(officeRow, OFFICE);
    expect(
      office.getResponse().details.current.cartSnapshot.schoolNationalIdFan,
    ).toBe(FAN);
  });
});

describe('PosRegisterService.suspendCart — a pupil’s identity', () => {
  const create = (snap: Record<string, unknown>) =>
    ({
      branchId: 115,
      label: '3aad',
      currency: 'ETB',
      itemCount: 1,
      total: 2000,
      cartSnapshot: { ...pupilRow().cartSnapshot, ...snap },
    }) as any;

  it('drops a masked FAN and stores the rest in its one spelling', async () => {
    const { service, written } = makeService();
    await service.suspendCart(
      create({
        schoolNationalIdFan: MASKED,
        schoolNationalStudentNo: 'stu 124796195',
        schoolSex: 'm',
      }),
      OWNER,
    );
    expect(written()).not.toHaveProperty('schoolNationalIdFan');
    expect(written().schoolNationalStudentNo).toBe('STU124796195');
    expect(written().schoolSex).toBe('M');
  });

  it('stores a FAN as its sixteen digits, and checks the roll for it', async () => {
    const { service, written, qb } = makeService();
    await service.suspendCart(
      create({ schoolNationalIdFan: '6304-2982-1708-7136' }),
      OWNER,
    );
    expect(written().schoolNationalIdFan).toBe(FAN);
    expect(qb.andWhere).toHaveBeenCalledWith(expect.any(String), {
      nationalIdFan: FAN,
    });
  });

  it('refuses a malformed value and a number already on the roll', async () => {
    const bad = makeService();
    await expect(
      bad.service.suspendCart(create({ schoolNationalIdFan: '1234' }), OWNER),
    ).rejects.toThrow('The National ID FAN must be 16 digits.');
    expect(bad.carts.save).not.toHaveBeenCalled();

    const taken = makeService({
      clash: { id: 9, cartSnapshot: { hotelGuestName: 'Ansal Cumar' } },
    });
    const err = await taken.service
      .suspendCart(create({ schoolNationalIdFan: FAN }), OWNER)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toContain('National ID FAN ending 7136');
    expect(err.message).not.toContain(FAN);
  });

  it('leaves another format’s basket exactly as sent', async () => {
    const { service, written } = makeService();
    const cartSnapshot = {
      serviceFormat: 'RETAIL',
      cartLines: [{ name: 'Rice' }],
      schoolSex: 'f',
    };
    await service.suspendCart({ ...create({}), cartSnapshot }, OWNER);
    expect(written()).toEqual(cartSnapshot);
  });
});

describe('PosRegisterService — who is served the FAN', () => {
  it('the owner, a manager and the office read it; the fee desk, a teacher and nobody do not', async () => {
    const may = (assignment: any, actor: any) =>
      makeService({ assignment }).service.mayReadPupilIdentity(115, actor);
    expect(await may(null, OWNER)).toBe(true);
    expect(await may(officeRow, OFFICE)).toBe(true);
    expect(
      await may({ role: 'MANAGER', isActive: true, permissions: [] }, OFFICE),
    ).toBe(true);
    expect(await may(null, { id: 5, roles: ['SUPER_ADMIN'] })).toBe(true);
    expect(await may(cashierRow, CASHIER)).toBe(false);
    expect(
      await may(
        { role: 'OPERATOR', isActive: true, permissions: ['VIEW_CLASS_BOARD'] },
        CASHIER,
      ),
    ).toBe(false);
    expect(await may({ ...officeRow, isActive: false }, OFFICE)).toBe(false);
    expect(await may(officeRow, null)).toBe(false);
    expect(await may(officeRow, { id: null })).toBe(false);
  });

  it('masks for everyone else, and looks nobody up when there is no FAN', async () => {
    const cart = pupilRow(identity);
    const cashier = makeService({ assignment: cashierRow });
    const served = await cashier.service.pupilIdentityFor(115, CASHIER, cart);
    expect(served.cartSnapshot.schoolNationalIdFan).toBe(MASKED);
    expect(cart.cartSnapshot.schoolNationalIdFan).toBe(FAN);

    const office = makeService({ assignment: officeRow });
    expect(await office.service.pupilIdentityFor(115, OFFICE, cart)).toBe(cart);

    const unknown = makeService({ assignment: officeRow });
    expect(
      (await unknown.service.pupilIdentityFor(115, null, cart)).cartSnapshot
        .schoolNationalIdFan,
    ).toBe(MASKED);

    const plain = makeService({ assignment: cashierRow });
    const basket = pupilRow();
    expect(await plain.service.pupilIdentityFor(115, CASHIER, basket)).toBe(
      basket,
    );
    expect(plain.staff.findOne).not.toHaveBeenCalled();
    expect(plain.branches.findOne).not.toHaveBeenCalled();
  });
});

describe('PosRegisterService.findSuspendedCartsConditional — the FAN and the ETag', () => {
  const query: any = {
    branchId: 115,
    page: 1,
    limit: 500,
    status: 'SUSPENDED',
  };
  const school = (assignment: any) =>
    makeService({
      assignment,
      version: { count: '1', latest: stamp, fans: '1' },
      rows: [pupilRow(identity)],
    });

  it('a branch with no FAN keeps the tag it always had, and nobody is looked up', async () => {
    const { service, staff, branches } = makeService({
      assignment: cashierRow,
      version: { count: '1', latest: stamp, fans: '0' },
      rows: [pupilRow()],
    });
    const result = await service.findSuspendedCartsConditional(
      query,
      undefined,
      null,
      CASHIER,
    );
    expect(result.etag).toBe(`W/"sc-1-${stamp.getTime()}-1-500"`);
    expect(staff.findOne).not.toHaveBeenCalled();
    expect(branches.findOne).not.toHaveBeenCalled();
  });

  it('names the office’s page and everyone else’s differently', async () => {
    const office = await school(
      officeRow,
    ).service.findSuspendedCartsConditional(query, undefined, null, OFFICE);
    const cashier = await school(
      cashierRow,
    ).service.findSuspendedCartsConditional(query, undefined, null, CASHIER);
    expect(office.etag).toBe(`W/"sc-1-${stamp.getTime()}-1-500-f"`);
    expect(cashier.etag).toBe(`W/"sc-1-${stamp.getTime()}-1-500-m"`);
    expect(office.page?.items[0].cartSnapshot.schoolNationalIdFan).toBe(FAN);
    expect(cashier.page?.items[0].cartSnapshot.schoolNationalIdFan).toBe(
      MASKED,
    );
  });

  it('never tells a masked reader the office’s copy is current — the shared tablet', async () => {
    const office = await school(
      officeRow,
    ).service.findSuspendedCartsConditional(query, undefined, null, OFFICE);
    const teacher = school(cashierRow);
    const result = await teacher.service.findSuspendedCartsConditional(
      query,
      office.etag,
      null,
      CASHIER,
    );
    expect(result.notModified).toBe(false);
    expect(result.page?.items[0].cartSnapshot.schoolNationalIdFan).toBe(MASKED);
    // …and their own tag still answers "not modified" without loading a row.
    const again = await teacher.service.findSuspendedCartsConditional(
      query,
      result.etag,
      null,
      CASHIER,
    );
    expect(again.notModified).toBe(true);
    expect(teacher.qb.getManyAndCount).toHaveBeenCalledTimes(1);
  });

  it('with nobody known, masks', async () => {
    const result = await school(
      officeRow,
    ).service.findSuspendedCartsConditional(query, undefined);
    expect(result.etag).toMatch(/-m"$/);
    expect(result.page?.items[0].cartSnapshot.schoolNationalIdFan).toBe(MASKED);
  });

  it('masks a FAN written between the version read and the page read', async () => {
    const { service } = makeService({
      assignment: cashierRow,
      version: { count: '1', latest: stamp, fans: '0' },
      rows: [pupilRow(identity)],
    });
    const result = await service.findSuspendedCartsConditional(
      query,
      undefined,
      null,
      CASHIER,
    );
    expect(result.page?.items[0].cartSnapshot.schoolNationalIdFan).toBe(MASKED);
  });
});

describe('PosRegisterController — every answer with a held cart passes the mask', () => {
  const req = {
    user: { id: 2470, email: 'cashier@x', roles: ['POS_OPERATOR'] },
  };
  const cart = { id: 1, cartSnapshot: { schoolNationalIdFan: FAN } };
  const masked = { id: 1, cartSnapshot: { schoolNationalIdFan: MASKED } };
  const make = () => {
    const service: any = {
      pupilIdentityFor: jest.fn(async () => masked),
      teacherClassScope: jest.fn(async () => null),
    };
    for (const method of [
      'findSuspendedCartOnBranch',
      'suspendCart',
      'updateSuspendedCart',
      'resumeSuspendedCart',
      'discardSuspendedCart',
      'ackKitchenCancellations',
    ])
      service[method] = jest.fn(async () => cart);
    return { service, controller: new PosRegisterController(service) };
  };

  it.each([
    [
      'findSuspendedCart',
      (c: any) => c.findSuspendedCart(1, { branchId: 115 }, req),
    ],
    ['suspendCart', (c: any) => c.suspendCart({ branchId: 115 }, req)],
    [
      'updateSuspendedCart',
      (c: any) => c.updateSuspendedCart(1, { branchId: 115 }, req),
    ],
    [
      'resumeSuspendedCart',
      (c: any) => c.resumeSuspendedCart(1, { branchId: 115 }, req),
    ],
    [
      'discardSuspendedCart',
      (c: any) => c.discardSuspendedCart(1, { branchId: 115 }, req),
    ],
    [
      'ackKitchenCancellations',
      (c: any) => c.ackKitchenCancellations(1, { branchId: 115 }, req),
    ],
  ])('%s', async (_name, call) => {
    const { service, controller } = make();
    expect(await call(controller)).toBe(masked);
    expect(service.pupilIdentityFor).toHaveBeenCalledWith(
      115,
      { id: 2470, roles: ['POS_OPERATOR'] },
      cart,
    );
  });

  it('the list hands the reader to the conditional read, which masks and tags', async () => {
    const { service, controller } = make();
    service.findSuspendedCartsConditional = jest.fn(async () => ({
      etag: 'W/"sc-1-1-1-500-m"',
      notModified: false,
      page: { items: [masked] },
    }));
    const res: any = { setHeader: jest.fn(), status: jest.fn() };
    const page = await controller.findSuspendedCarts(
      { branchId: 115 } as any,
      { ...req, headers: { 'if-none-match': 'W/"x"' } },
      res,
    );
    expect(page).toEqual({ items: [masked] });
    expect(service.findSuspendedCartsConditional).toHaveBeenCalledWith(
      { branchId: 115 },
      'W/"x"',
      null,
      { id: 2470, roles: ['POS_OPERATOR'] },
    );
    expect(res.setHeader).toHaveBeenCalledWith('ETag', 'W/"sc-1-1-1-500-m"');
  });

  it('with no user on the request, nobody is known', async () => {
    const { service, controller } = make();
    await controller.resumeSuspendedCart(1, { branchId: 115 }, {});
    expect(service.pupilIdentityFor).toHaveBeenCalledWith(115, null, cart);
  });
});
