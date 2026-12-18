package local.xiaohei.android

import local.xiaohei.android.ServerAddress.Parsed
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerAddressTest {
    private fun ok(input: String): ServerAddress {
        val parsed = ServerAddress.parse(input)
        assertTrue("$input 应该能解析，实际 $parsed", parsed is Parsed.Ok)
        return (parsed as Parsed.Ok).address
    }

    private fun bad(input: String) {
        val parsed = ServerAddress.parse(input)
        assertTrue("$input 不该被接受，实际 $parsed", parsed is Parsed.Bad)
    }

    @Test
    fun `只写地址就用默认端口`() {
        assertEquals(ServerAddress("100.64.1.2", 8788), ok("100.64.1.2"))
    }

    @Test
    fun `带端口、带 http 前缀、带结尾斜杠都行`() {
        assertEquals(ServerAddress("100.64.1.2", 9000), ok("100.64.1.2:9000"))
        assertEquals(ServerAddress("100.64.1.2", 8788), ok("http://100.64.1.2:8788/"))
        assertEquals(ServerAddress("100.64.1.2", 8788), ok("HTTP://100.64.1.2:8788"))
        assertEquals(ServerAddress("100.64.1.2", 8788), ok("  100.64.1.2  "))
    }

    @Test
    fun `整条配对链接贴进来也只取地址，配对码不留下`() {
        assertEquals(ServerAddress("100.64.1.2", 8788), ok("http://100.64.1.2:8788/#pair=ABCDEFGH"))
        assertEquals(ServerAddress("100.64.1.2", 8788), ok("100.64.1.2:8788/s/abc?x=1"))
    }

    @Test
    fun `Tailscale 地址段的两端`() {
        ok("100.64.0.1")
        ok("100.127.255.254")
        bad("100.63.255.255")
        bad("100.128.0.1")
    }

    @Test
    fun `不是 Tailscale 地址一律不收：内网、回环、公网、别的 100 开头`() {
        for (input in listOf("10.0.0.1", "192.168.1.5", "127.0.0.1", "8.8.8.8", "101.64.0.1", "0.0.0.0")) bad(input)
    }

    @Test
    fun `域名不收，https 不收`() {
        bad("example.com")
        bad("example.com:8788")
        bad("lpt031797.tail20dcad.ts.net")
        bad("https://100.64.1.2:8788")
        bad("localhost")
    }

    @Test
    fun `主机里夹着用户名或别的主机的写法不收`() {
        bad("100.64.1.2@evil.com")
        bad("evil.com@100.64.1.2")
        bad("100.64.1.2.evil.com")
        bad("http://evil.com/100.64.1.2")
    }

    @Test
    fun `八位组写法要规矩：缺段、多段、超 255、空段、非数字、超长数字`() {
        for (input in listOf("100.64.137", "100.64.1.2.1", "100.64.137.256", "100..137.8", "100.64.137.x", "100.64.137.0008", "")) bad(input)
        bad("   ")
    }

    @Test
    fun `全角数字、符号不被当成数字`() {
        bad("１００.96.137.8")
        bad("100.+96.137.8")
        bad("100. 96.137.8")
    }

    @Test
    fun `端口要合法：太小、太大、空、非数字`() {
        for (input in listOf("100.64.1.2:80", "100.64.1.2:1023", "100.64.1.2:65536", "100.64.1.2:", "100.64.1.2:abc", "100.64.1.2:-1", "100.64.1.2:123456")) bad(input)
        ok("100.64.1.2:1024")
        ok("100.64.1.2:65535")
    }

    @Test
    fun `前导零的八位组会规范化，不会影响地址是否在段内`() {
        assertEquals("100.64.7.8", ok("100.096.007.008").host)
    }

    @Test
    fun `回显：默认端口省略，其余带上`() {
        assertEquals("100.64.1.2", ServerAddress("100.64.1.2", 8788).display)
        assertEquals("100.64.1.2:9000", ServerAddress("100.64.1.2", 9000).display)
        assertEquals("http://100.64.1.2:8788", ServerAddress("100.64.1.2", 8788).origin)
    }
}
