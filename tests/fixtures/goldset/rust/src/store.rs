pub trait Repo {
    fn save(&self);
}

pub struct FileRepo;

impl Repo for FileRepo {
    fn save(&self) {}
}

pub fn persist(r: &dyn Repo) {
    r.save();
}
