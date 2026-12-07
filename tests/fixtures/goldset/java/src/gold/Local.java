package gold;

import java.util.ArrayList;
import java.util.List;

public class Local {
    public void firstOf(List<Client> cs) {
        cs.get(0).configure();
    }

    public void local() {
        List<Repo> rs = new ArrayList<>();
        rs.get(0).save();
    }
}
