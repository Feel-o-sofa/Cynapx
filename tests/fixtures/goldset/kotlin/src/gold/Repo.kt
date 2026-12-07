package gold

interface Repo {
    fun save()
}

open class Base {
    open fun setup() {
        Util.log("setup")
    }
}

class FileRepo : Base(), Repo {
    override fun save() {
    }

    override fun setup() {
        super.setup()
    }
}
