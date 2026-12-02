import { BadRequestException } from '@nestjs/common';
import { HotelFolioService } from './hotel-folio.service';
import { HotelFolioStatus } from './entities/hotel-folio.entity';
import { HotelRoomStatus } from './entities/hotel-room.entity';

/**
 * openFolio — one stay, one folio.
 *
 * Muntaha Room 107 (2026-11-29): a double tap on Hold sent two opens 36 ms
 * apart, each with its own Date.now() idempotency key, and the server opened
 * folios 5067 and 5068. The cancellation voided 5068; 5067 stayed OPEN and the
 * board kept accruing 3,000 a night for a stay that never happened.
 */
describe('HotelFolioService — openFolio', () => {
  let service: HotelFolioService;
  let folioRepo: Record<string, unknown>;
  let txRepo: {
    findOne: jest.Mock;
    save: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let em: { query: jest.Mock; getRepository: jest.Mock };
  let qb: Record<string, jest.Mock>;
  let roomRepo: { findOne: jest.Mock };

  const folioRow = (over: Record<string, unknown> = {}) => ({
    id: 5067,
    branchId: 47,
    status: HotelFolioStatus.OPEN,
    roomNumber: '107',
    guestName: 'dr cadnan',
    checkInAt: '2026-11-29',
    checkOutAt: '2026-11-30',
    currency: 'ETB',
    chargesTotal: 0,
    paidAmount: null,
    createdAt: new Date('2026-11-29T12:47:32.376Z'),
    updatedAt: new Date('2026-11-29T12:47:32.376Z'),
    settledAt: null,
    voidedAt: null,
    ...over,
  });

  const dto = (over: Record<string, unknown> = {}) => ({
    branchId: 47,
    roomNumber: '107',
    guestName: 'dr cadnan',
    checkInAt: '2026-11-29',
    checkOutAt: '2026-11-30',
    currency: 'ETB',
    idempotencyKey: 'folio-open-47-107-1795956452069',
    ...over,
  });

  beforeEach(() => {
    qb = {};
    for (const m of ['where', 'andWhere', 'orderBy']) {
      qb[m] = jest.fn(() => qb);
    }
    qb.getOne = jest.fn(async () => null);
    txRepo = {
      findOne: jest.fn(async () => null),
      save: jest.fn(async (v) => ({
        id: 5068,
        ...v,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
      createQueryBuilder: jest.fn(() => qb),
    };
    em = {
      query: jest.fn(async () => []),
      getRepository: jest.fn(() => txRepo),
    };
    folioRepo = {
      findOne: jest.fn(async () => null),
      create: jest.fn((v) => v),
      manager: { transaction: jest.fn(async (fn) => fn(em)) },
    };
    roomRepo = { findOne: jest.fn(async () => null) };
    service = new HotelFolioService(
      folioRepo as never,
      {} as never,
      roomRepo as never,
      {} as never,
      {} as never,
    );
  });

  it('returns the stay’s existing OPEN folio instead of opening a duplicate', async () => {
    qb.getOne.mockResolvedValue(folioRow());

    const res = await service.openFolio(dto());

    expect(res.id).toBe(5067);
    expect(txRepo.save).not.toHaveBeenCalled();
  });

  it('matches the stay on branch, room, OPEN status, guest and check-in date', async () => {
    await service.openFolio(
      dto({ roomNumber: ' 107 ', guestName: ' Dr Cadnan ' }),
    );

    const params = Object.assign(
      {},
      ...[...qb.where.mock.calls, ...qb.andWhere.mock.calls].map(
        (c) => c[1] ?? {},
      ),
    );
    expect(params).toEqual({
      branchId: 47,
      room: '107',
      status: HotelFolioStatus.OPEN,
      guest: 'dr cadnan',
      checkInAt: '2026-11-29',
    });
  });

  it('serialises opens for the same room before looking for the stay', async () => {
    await service.openFolio(dto());

    expect(em.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',
      ['hotel-folio-open:47:107'],
    );
    expect(em.query.mock.invocationCallOrder[0]).toBeLessThan(
      qb.getOne.mock.invocationCallOrder[0],
    );
  });

  it('opens a new folio when the room has no OPEN folio for this stay', async () => {
    const res = await service.openFolio(dto());

    expect(txRepo.save).toHaveBeenCalledTimes(1);
    expect(txRepo.save.mock.calls[0][0]).toMatchObject({
      branchId: 47,
      roomNumber: '107',
      guestName: 'dr cadnan',
      status: HotelFolioStatus.OPEN,
      idempotencyKey: 'folio-open-47-107-1795956452069',
    });
    expect(res.id).toBe(5068);
  });

  it('a retried open with a known key returns that folio without a lock', async () => {
    (folioRepo.findOne as jest.Mock).mockResolvedValue(folioRow());

    const res = await service.openFolio(dto());

    expect(res.id).toBe(5067);
    expect(
      (folioRepo.manager as { transaction: jest.Mock }).transaction,
    ).not.toHaveBeenCalled();
  });

  it('still refuses a room under maintenance', async () => {
    roomRepo.findOne.mockResolvedValue({ status: HotelRoomStatus.MAINTENANCE });

    await expect(service.openFolio(dto() as never)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(txRepo.save).not.toHaveBeenCalled();
  });
});
