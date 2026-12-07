package gold

fun configure(): String {
    return "free"
}

class Client {
    fun configure(): String {
        return Util.format(1)
    }

    fun run(): String {
        return this.configure()
    }
}
