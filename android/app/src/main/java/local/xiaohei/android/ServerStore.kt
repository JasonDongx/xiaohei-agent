package local.xiaohei.android

import android.content.Context

/** 记住填过的电脑地址。登录凭证在 WebView 自己的 cookie 里，这里不存。 */
class ServerStore(context: Context) {
    private val prefs = context.getSharedPreferences("server", Context.MODE_PRIVATE)

    fun read(): ServerAddress? {
        val host = prefs.getString("host", null) ?: return null
        // 存的时候已经校验过；万一文件被改坏，按没填过处理，让人重新填。
        val parsed = ServerAddress.parse("$host:${prefs.getInt("port", ServerAddress.DEFAULT_PORT)}")
        return (parsed as? ServerAddress.Parsed.Ok)?.address
    }

    fun write(address: ServerAddress) {
        prefs.edit().putString("host", address.host).putInt("port", address.port).apply()
    }
}
