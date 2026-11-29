use crate::client::Client;
use crate::store::Repo;

pub fn persist_any<R: Repo>(r: &R) {
    r.save();
}

pub fn persist_where<R>(r: &R) where R: Repo {
    r.save();
}

pub fn load() -> Result<Client, String> {
    Ok(Client)
}

pub fn find() -> Option<Box<Client>> {
    None
}

pub fn via_try() -> Result<(), String> {
    let c = load()?;
    c.configure();
    Ok(())
}

pub fn via_unwrap() {
    find().unwrap().configure();
}

pub fn configure_all(cs: &[Client]) {
    for c in cs {
        c.configure();
    }
}
