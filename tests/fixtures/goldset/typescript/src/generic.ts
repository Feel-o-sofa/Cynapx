import { Repo } from './store';

export function persistAll(rs: Repo[]): void {
    for (const r of rs) {
        r.save();
    }
}

export function persistOne<R extends Repo>(r: R): void {
    r.save();
}
