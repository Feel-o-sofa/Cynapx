package gold;

import java.util.List;

public class Generic {
    public <R extends Repo> void persist(R r) {
        r.save();
    }

    public void configureAll(List<Client> cs) {
        for (Client c : cs) {
            c.configure();
        }
    }
}
