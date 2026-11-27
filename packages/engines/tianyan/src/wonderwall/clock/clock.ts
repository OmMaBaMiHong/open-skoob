/**
 * Clock used for the simulation sandbox.
 * Translated from wonderwall/clock/clock.py
 */
export class Clock {
  private realStartTime: Date;
  private k: number;
  private timeStep: number;

  constructor(k: number = 1) {
    this.realStartTime = new Date();
    this.k = k;
    this.timeStep = 0;
  }

  timeTransfer(nowTime: Date, startTime: Date): Date {
    const timeDiff = nowTime.getTime() - this.realStartTime.getTime();
    const adjustedDiff = this.k * timeDiff;
    return new Date(startTime.getTime() + adjustedDiff);
  }

  checkpoint() { return { realStartTime: this.realStartTime, timeStep: this.timeStep }; }
  restore(value: ReturnType<Clock['checkpoint']>): void { this.realStartTime = value.realStartTime; this.timeStep = value.timeStep; }

  getTimeStep(): string {
    return String(this.timeStep);
  }

  incrementTimeStep(): void {
    this.timeStep++;
  }
}
