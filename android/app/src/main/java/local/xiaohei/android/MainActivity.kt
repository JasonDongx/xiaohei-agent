package local.xiaohei.android

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.TextView

/**
 * 小黑的手机壳：一个 WebView，加载电脑上小黑提供的手机页面。
 *
 * 页面和后端都在电脑上，所以页面更新不用重装应用。这里只管三件事：
 * 记住电脑的地址、把网页装进一个独立窗口、连不上时说清楚原因。
 */
class MainActivity : Activity() {
    private lateinit var store: ServerStore
    private lateinit var root: FrameLayout
    private lateinit var webHost: FrameLayout
    private lateinit var progress: ProgressBar
    private lateinit var setupView: View
    private lateinit var errorView: View
    private lateinit var addressField: EditText
    private lateinit var addressError: TextView
    private lateinit var errorDetail: TextView

    private var webView: WebView? = null
    private var server: ServerAddress? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val handler = Handler(Looper.getMainLooper())
    private var loadTimeout: Runnable? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        root = findViewById(R.id.root)
        webHost = findViewById(R.id.web_host)
        progress = findViewById(R.id.progress)
        setupView = findViewById(R.id.setup)
        errorView = findViewById(R.id.error)
        addressField = findViewById(R.id.address)
        addressError = findViewById(R.id.address_error)
        errorDetail = findViewById(R.id.error_detail)
        store = ServerStore(this)

        // 目标版本 35 起应用画在状态栏、导航栏后面：自己按系统栏和键盘的高度留出空位，
        // 网页放在中间；键盘弹出时网页跟着缩短，贴底的输入框不会被盖住。
        root.setOnApplyWindowInsetsListener { view, insets ->
            val bars = insets.getInsets(
                WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime(),
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsets.CONSUMED
        }

        findViewById<Button>(R.id.connect).setOnClickListener { connect() }
        addressField.setOnEditorActionListener { _, action, event ->
            val enter = event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN
            if (action == EditorInfo.IME_ACTION_GO || enter) connect().let { true } else false
        }
        findViewById<Button>(R.id.retry).setOnClickListener { showWeb() }
        findViewById<Button>(R.id.change).setOnClickListener { showSetup() }

        server = store.read()
        if (server == null) showSetup() else showWeb()
    }

    // ---- 三个界面：设置地址 / 网页 / 连不上 ----

    private fun showSetup() {
        cancelTimeout()
        destroyWebView()
        errorView.visibility = View.GONE
        progress.visibility = View.GONE
        setupView.visibility = View.VISIBLE
        addressError.visibility = View.GONE
        addressField.setText(server?.display ?: "")
        addressField.setSelection(addressField.text.length)
        addressField.requestFocus()
    }

    private fun connect() {
        when (val parsed = ServerAddress.parse(addressField.text.toString())) {
            is ServerAddress.Parsed.Bad -> {
                addressError.text = parsed.reason
                addressError.visibility = View.VISIBLE
            }
            is ServerAddress.Parsed.Ok -> {
                server = parsed.address
                store.write(parsed.address)
                (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(addressField.windowToken, 0)
                showWeb()
            }
        }
    }

    private fun showWeb() {
        val address = server ?: return showSetup()
        setupView.visibility = View.GONE
        errorView.visibility = View.GONE
        destroyWebView()
        val view = createWebView(address)
        webView = view
        webHost.addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        view.loadUrl("${address.origin}/")
    }

    private fun showError(detail: String) {
        cancelTimeout()
        progress.visibility = View.GONE
        // 网页留着但不让看：重试会重建。
        destroyWebView()
        errorDetail.text = detail
        errorView.visibility = View.VISIBLE
    }

    // ---- WebView ----

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(address: ServerAddress): WebView {
        val debuggable = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        WebView.setWebContentsDebuggingEnabled(debuggable)
        val view = WebView(this)
        return view.apply {
            setBackgroundColor(getColor(R.color.bg))
            overScrollMode = View.OVER_SCROLL_NEVER
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                // 页面只来自电脑上的小黑，用不到本机文件和 content://。
                allowFileAccess = false
                allowContentAccess = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                mediaPlaybackRequiresUserGesture = true
                userAgentString = "$userAgentString XiaoheiApp/1"
            }
            CookieManager.getInstance().apply {
                setAcceptCookie(true)
                // 只要电脑自己这一个来源的 cookie，页面里嵌的别的站不给种。
                setAcceptThirdPartyCookies(view, false)
            }
            webViewClient = ShellClient(address)
            webChromeClient = ShellChromeClient()
            addJavascriptInterface(Bridge(), "XiaoheiApp")
        }
    }

    private fun destroyWebView() {
        webView?.let { view ->
            webHost.removeView(view)
            view.stopLoading()
            view.destroy()
        }
        webView = null
    }

    private fun armTimeout() {
        cancelTimeout()
        // 电脑睡着或 Tailscale 断了时，系统要等很久才报错；这里 20 秒没起来就直接说连不上。
        loadTimeout = Runnable { showError("20 秒内没有响应") }.also { handler.postDelayed(it, 20_000) }
    }

    private fun cancelTimeout() {
        loadTimeout?.let { handler.removeCallbacks(it) }
        loadTimeout = null
    }

    /** 只在设置的那个电脑地址里浏览，别的链接交给系统浏览器。 */
    private inner class ShellClient(private val address: ServerAddress) : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            if (isOurs(uri)) return false
            if (uri.scheme == "http" || uri.scheme == "https") {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                } catch (_: ActivityNotFoundException) {
                    // 没有能打开的应用：当没点。
                }
            }
            // 其余协议（file、intent、javascript……）一律不放行。
            return true
        }

        private fun isOurs(uri: Uri): Boolean {
            val port = if (uri.port == -1) 80 else uri.port
            return uri.scheme == "http" && uri.host == address.host && port == address.port
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            if (isOurs(Uri.parse(url))) armTimeout()
            progress.progress = 0
            progress.visibility = View.VISIBLE
        }

        override fun onPageFinished(view: WebView, url: String) {
            cancelTimeout()
            progress.visibility = View.GONE
            // 登录凭证在 cookie 里：落盘，应用被杀后重开还认得。
            CookieManager.getInstance().flush()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) showError(error.description.toString())
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // 渲染进程被系统回收或崩了：整个重建，别带着一个死 WebView 一起崩。
            showWeb()
            return true
        }
    }

    private inner class ShellChromeClient : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            progress.progress = newProgress
            // 文档拿到了，页面能起来：不用再等超时。
            if (newProgress >= 70) cancelTimeout()
        }

        // 页面里的「添加图片」：用系统的选择器。
        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            // WebView 自己拼的 intent 在个别 ROM 上找不到处理器；那就退回到最标准的「选图片」。
            val candidates = mutableListOf<Intent>()
            runCatching { candidates.add(params.createIntent()) }
            candidates.add(
                Intent(Intent.ACTION_GET_CONTENT).apply {
                    type = "image/*"
                    addCategory(Intent.CATEGORY_OPENABLE)
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                },
            )
            for (intent in candidates) {
                try {
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, REQUEST_FILE)
                    return true
                } catch (_: ActivityNotFoundException) {
                    // 没有应用能打开它，试下一个。
                }
            }
            fileCallback = null
            callback.onReceiveValue(null)
            return false
        }

        // 页面不需要相机、麦克风、定位：一律拒绝。
        override fun onPermissionRequest(request: PermissionRequest) {
            request.deny()
        }
    }

    /** 页面能调的只有这两个：换电脑地址、问应用版本。 */
    private inner class Bridge {
        @JavascriptInterface
        fun changeServer() {
            runOnUiThread { showSetup() }
        }

        @JavascriptInterface
        fun version(): String = "1"
    }

    // ---- 系统回调 ----

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQUEST_FILE) {
            fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            fileCallback = null
        } else {
            @Suppress("DEPRECATION")
            super.onActivityResult(requestCode, resultCode, data)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val web = webView
        when {
            // 在设置地址的页面里按返回：有地址就回到网页，没有就退出。
            setupView.visibility == View.VISIBLE && server != null -> showWeb()
            web != null && errorView.visibility != View.VISIBLE && web.canGoBack() -> web.goBack()
            else -> {
                @Suppress("DEPRECATION")
                super.onBackPressed()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
    }

    override fun onPause() {
        webView?.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onDestroy() {
        cancelTimeout()
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        destroyWebView()
        super.onDestroy()
    }

    private companion object {
        const val REQUEST_FILE = 1001
    }
}
