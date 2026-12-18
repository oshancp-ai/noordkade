// Pure piecewise-linear mapping between real time and virtual time.
import type { Schedule } from '../config/schedule.ts';

interface Piece {
  realFrom: number;
  realTo: number;
  virtualFrom: number;
  virtualTo: number;
  speed: number;
}

export class TimeMapping {
  private readonly pieces: Piece[];
  readonly realStart: number;
  readonly virtualStart: number;

  constructor(schedule: Schedule, realStart: number) {
    this.realStart = realStart;
    this.virtualStart = schedule.segments[0]!.virtualFrom;
    let realCursor = realStart;
    this.pieces = schedule.segments.map((s) => {
      const realLength = (s.virtualTo - s.virtualFrom) / s.speed;
      const piece = {
        realFrom: realCursor,
        realTo: realCursor + realLength,
        virtualFrom: s.virtualFrom,
        virtualTo: s.virtualTo,
        speed: s.speed,
      };
      realCursor += realLength;
      return piece;
    });
  }

  /** Virtual ms at a real instant. Before the real start, virtual time stands at its start. */
  toVirtual(real: number): number {
    if (real <= this.realStart) return this.virtualStart;
    const p = this.pieceByReal(real);
    return p.virtualFrom + (real - p.realFrom) * p.speed;
  }

  /** Real instant at which virtual time reaches `virtual`. */
  toReal(virtual: number): number {
    if (virtual <= this.virtualStart) return this.realStart;
    const p = this.pieceByVirtual(virtual);
    return p.realFrom + (virtual - p.virtualFrom) / p.speed;
  }

  speedAtVirtual(virtual: number): number {
    return this.pieceByVirtual(Math.max(virtual, this.virtualStart)).speed;
  }

  private pieceByReal(real: number): Piece {
    for (const p of this.pieces) if (real < p.realTo) return p;
    return this.pieces[this.pieces.length - 1]!;
  }

  private pieceByVirtual(virtual: number): Piece {
    for (const p of this.pieces) if (virtual < p.virtualTo) return p;
    return this.pieces[this.pieces.length - 1]!;
  }
}
