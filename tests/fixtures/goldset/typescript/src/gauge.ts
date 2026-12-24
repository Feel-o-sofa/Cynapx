import { log, factorial } from './util';

export class Gauge {
    constructor(private raw: number) {
        log('new');
    }

    get level(): number {
        return factorial(this.raw);
    }

    set level(n: number) {
        log('set');
        this.raw = n;
    }
}

export function raise(g: Gauge): void {
    g.level += 1;
}

export function build(): Gauge {
    return new Gauge(1);
}
