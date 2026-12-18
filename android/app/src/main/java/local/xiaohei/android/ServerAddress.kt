package local.xiaohei.android

/**
 * 电脑上小黑的地址。只收 Tailscale 分配的地址（100.64.0.0/10）。
 *
 * 手机页面的登录凭证是 cookie，只该发给自己的电脑：这里不收域名、不收内网地址、不收 https，
 * 填错了、或者被人诱导填成别的主机，应用也不会往那里连。
 */
data class ServerAddress(val host: String, val port: Int) {
    val origin: String get() = "http://$host:$port"

    /** 输入框里回显用的写法。 */
    val display: String get() = if (port == DEFAULT_PORT) host else "$host:$port"

    sealed interface Parsed {
        data class Ok(val address: ServerAddress) : Parsed
        data class Bad(val reason: String) : Parsed
    }

    companion object {
        const val DEFAULT_PORT = 8788

        /**
         * 接受 `100.64.1.2`、`100.64.1.2:8788`、`http://100.64.1.2:8788/` 这几种写法，
         * 带路径、查询、片段的（比如把配对链接整条贴进来）只取地址部分。
         */
        fun parse(input: String): Parsed {
            var text = input.trim()
            if (text.isEmpty()) return Parsed.Bad("先填电脑的地址")
            if (text.startsWith("https://", ignoreCase = true)) {
                return Parsed.Bad("电脑上的小黑目前只有 http 地址，去掉 https")
            }
            if (text.startsWith("http://", ignoreCase = true)) text = text.substring("http://".length)
            // 只取「主机[:端口]」，后面的路径、查询、片段都丢掉。
            val end = text.indexOfFirst { it == '/' || it == '?' || it == '#' }
            if (end >= 0) text = text.substring(0, end)
            if (text.isEmpty()) return Parsed.Bad("先填电脑的地址")

            val colon = text.indexOf(':')
            val hostPart = if (colon >= 0) text.substring(0, colon) else text
            val portPart = if (colon >= 0) text.substring(colon + 1) else ""

            val octets = hostPart.split('.')
            val numbers = octets.map { part ->
                // 只收 1 到 3 位纯数字，「０１」「+1」「 1」这类写法一律不认。
                if (part.isEmpty() || part.length > 3 || !part.all { it in '0'..'9' }) null else part.toInt()
            }
            if (octets.size != 4 || numbers.any { it == null || it > 255 }) {
                return Parsed.Bad("地址要写成 100.x.x.x 这样的 Tailscale 地址")
            }
            val first = numbers[0]!!
            val second = numbers[1]!!
            if (first != 100 || second < 64 || second > 127) {
                return Parsed.Bad("这不是 Tailscale 的地址（应该以 100. 开头）。在电脑的设置 → 手机里能看到")
            }

            val port = when {
                colon < 0 -> DEFAULT_PORT
                portPart.isEmpty() || portPart.length > 5 || !portPart.all { it in '0'..'9' } ->
                    return Parsed.Bad("端口写不对")
                else -> portPart.toInt()
            }
            if (port < 1024 || port > 65535) return Parsed.Bad("端口要在 1024 到 65535 之间")
            return Parsed.Ok(ServerAddress(hostPart.split('.').joinToString(".") { it.toInt().toString() }, port))
        }
    }
}
