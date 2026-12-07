use crate::client::Client;

pub fn configure_local() {
    let cs: Vec<Client> = Vec::new();
    for c in &cs {
        c.configure();
    }
}

pub fn configure_first(cs: &[Client]) {
    cs[0].configure();
}
