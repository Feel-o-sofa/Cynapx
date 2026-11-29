export interface Repo {
    save(): void;
}

export class FileRepo implements Repo {
    save(): void {}
}

export function persist(r: Repo): void {
    r.save();
}
