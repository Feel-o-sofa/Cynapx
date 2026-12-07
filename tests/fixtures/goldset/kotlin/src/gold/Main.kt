package gold

class Main(private val repo: Repo) {
    private val client = Client()

    fun useClient(c: Client) {
        c.configure()
        configure()
        Util.log(Util.format(Util.factorial(5)).toString())
    }

    fun viaLocal() {
        val other = Client()
        other.run()
    }

    fun viaField() {
        client.run()
        repo.save()
    }

    fun viaList(cs: List<Client>) {
        for (c in cs) {
            c.configure()
        }
        cs[0].run()
    }

    fun shutdown() {
        println("bye")
    }
}
