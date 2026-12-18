import java.util.Properties

plugins {
    id("com.android.application")
}

// 发布签名：密钥和口令放在仓库外（~/.config/xiaohei/android-signing.properties），不进版本库。
// 以后更新要覆盖安装，必须用同一把密钥签，所以密钥丢了就只能卸载重装。
// 没有这个文件时（别的机器上第一次构建）退回调试签名，能装、能试，但和正式签名的包不能互相覆盖。
val signingProps = Properties().apply {
    val file = File(System.getProperty("user.home"), ".config/xiaohei/android-signing.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

android {
    namespace = "local.xiaohei.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "local.xiaohei.android"
        // 11：窗口边衬区的新接口（WindowInsets.Type）从这一版开始有，不用写兼容分支。
        minSdk = 30
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    signingConfigs {
        if (signingProps.isNotEmpty()) {
            create("release") {
                storeFile = File(signingProps.getProperty("storeFile"))
                storePassword = signingProps.getProperty("storePassword")
                keyAlias = signingProps.getProperty("keyAlias")
                keyPassword = signingProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            // 代码很少，不混淆：出错时堆栈能直接看懂。
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = true
        warningsAsErrors = false
    }
}

dependencies {
    // 只有 JVM 单元测试用到；应用本身不依赖任何第三方库，只用系统自带的 WebView。
    testImplementation("junit:junit:4.13.2")
}
