package gold

object Util {
    fun format(n: Int): String {
        return "#$n"
    }

    fun log(msg: String) {
    }

    fun factorial(n: Int): Int {
        return if (n <= 1) 1 else n * factorial(n - 1)
    }
}
