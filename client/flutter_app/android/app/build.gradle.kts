import java.util.Properties

plugins {
    id("com.android.application")
    id("kotlin-android")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
    // HMS AGC 插件：构建期把 app/agconnect-services.json 处理进资源（须在 AGP 之后应用）
    id("com.huawei.agconnect")
}

// 签名凭据只从本机忽略文件或环境变量读取，绝不写进版本库。
// 优先级：CI 环境变量 > android/key.properties（已被 .gitignore 忽略）> 明确报错。
// debug/release 共用正式签名（HMS AGC 指纹强校验），缺凭据时不静默降级到 debug.keystore。
// 注意：脚本作用域里 `java` 是 Gradle 的 Java 扩展，不能用 java.util.Properties 全限定名，
// 必须走顶部 import；同理避免 takeIf/it 的类型推断歧义，写成显式 if。
val keystoreProperties = Properties()
val keystorePropertiesFile = rootProject.file("key.properties")
if (keystorePropertiesFile.isFile) {
    keystorePropertiesFile.inputStream().use { keystoreProperties.load(it) }
}

fun signingCredential(envName: String, propKey: String): String {
    val fromEnv = System.getenv(envName)
    if (!fromEnv.isNullOrBlank()) return fromEnv
    val fromFile = keystoreProperties.getProperty(propKey)
    if (!fromFile.isNullOrBlank()) return fromFile
    throw org.gradle.api.GradleException(
        "缺少 Android 签名口令：请设置环境变量 $envName，或在 android/key.properties 中配置 " +
            "$propKey=<口令>（该文件已被 .gitignore 忽略，禁止提交）。"
    )
}

// 高德 Android 定位 key（2026-11-18）：注入 manifest meta-data com.amap.api.v2.apikey。
// 优先级：环境变量 AMAP_ANDROID_KEY > android/amap.properties 的 amap.apiKey > 空。
// 空值时 SDK 不会被初始化，Dart 侧自动回退 geolocator（不影响定位可用性）。
val amapProperties = Properties()
val amapPropertiesFile = rootProject.file("amap.properties")
if (amapPropertiesFile.isFile) {
    amapPropertiesFile.inputStream().use { amapProperties.load(it) }
}
val amapApiKey: String =
    (System.getenv("AMAP_ANDROID_KEY") ?: amapProperties.getProperty("amap.apiKey") ?: "").trim()

android {
    namespace = "com.example.private_ai_app"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    // AGC 配置单一源（2026-11-22）：仓库里只保留 app/agconnect-services.json。
    // 运行时 MobilePushPlugin 从 assets 读 app_id，所以构建期复制一份进去。
    // 旧做法是手工维护 src/main/assets/ 里的第二份副本——换 AGC 应用时漏改就会
    // 打出旧 app_id，token 必然失败。
    sourceSets {
        getByName("main") {
            assets.srcDir(layout.buildDirectory.dir("generated/agc-assets").get().asFile)
        }
    }

    // CameraX 的 ProcessCameraProvider 暴露 ListenableFuture 类型。占位包
    // listenablefuture:1.0 与 guava 33+（自带 ListenableFuture）重复类冲突
    // （checkDebugDuplicateClasses 炸），全局排除占位包，类型统一由 guava 提供。
    configurations.all {
        resolutionStrategy {
            exclude(mapOf("group" to "com.google.guava", "module" to "listenablefuture"))
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        // flutter_local_notifications 22+ 要求开启 core library desugaring
        isCoreLibraryDesugaringEnabled = true
    }

    // 安装包压缩（2026-12-16 用户要求）：默认 extractNativeLibs=false 时 .so 在
    // APK 里原样存储；改用传统打包让 jniLibs 参与 zip 压缩，下载体积更小。
    // 代价是安装时解压，安装后磁盘占用略增（换来用户下载更小）。
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }

    kotlinOptions {
        jvmTarget = JavaVersion.VERSION_17.toString()
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        // 应用身份 = NextBot 品牌包名（2026-10-13 用户定调）。华为 AGC 注册的包名必须与此
        // 完全一致。注意 namespace（Kotlin 源码包）仍为 com.example.private_ai_app，
        // AGP 8 允许二者不同，勿混淆。
        applicationId = "com.nextbot.app"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        // MediaPipe Tasks Vision 要求 Android 9（API 28）及以上；Flutter 默认值更低。
        minSdk = maxOf(flutter.minSdkVersion, 28)
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
        // 高德定位 key 注入 manifest（见文件顶部的 amapApiKey 解析）。
        manifestPlaceholders["amapApiKey"] = amapApiKey

        // ABI 白名单（2026-12-16 用户定稿：只发 64 位，32 位老机不再支持）。
        // 必须写在 defaultConfig：flutter 插件在 apply 阶段已经把
        // defaultConfig.ndk.abiFilters 设成它的默认清单（armeabi-v7a + arm64-v8a），
        // 只在本文件的 buildTypes 里 `+=` 是**叠加**而不是替换，32 位的 .so
        // 依旧会打进包（实测 release 仍然带着 armeabi-v7a 的 libapp.so/libflutter.so
        // 与插件库，白多出 ~54MB）。这里先 clear 再 add，才是真正裁掉。
        ndk {
            abiFilters.clear()
            abiFilters.add("arm64-v8a")
            // -Emulator 构建（build_apk.ps1 置 NEXTBOT_INCLUDE_X64=1）额外带 x86_64：
            // 模拟器缺这个 ABI 只能跑 ARM 转译，TLS 握手慢到触发建连超时。
            if (System.getenv("NEXTBOT_INCLUDE_X64") == "1") {
                abiFilters.add("x86_64")
            }
        }
    }

    // NextBot 正式签名（2026-10-13）：nextbot-release.jks 与华为 AGC 登记的
    // SHA-256 指纹绑定（HMS 注册强校验），debug/release 统一用它——任何构建
    // 的签名指纹都与 AGC 登记一致。keystore 备份在桌面 nextbot-signing/。
    // 口令不落版本库：见文件顶部的 signingCredential（key.properties / 环境变量）。
    signingConfigs {
        create("nextbot") {
            storeFile = file("nextbot-release.jks")
            storePassword = signingCredential("NEXTBOT_STORE_PASSWORD", "storePassword")
            keyAlias = "nextbot"
            keyPassword = signingCredential("NEXTBOT_KEY_PASSWORD", "keyPassword")
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("nextbot")
            // 只打真机在用的 ABI（2026-12-08）：flutter --target-platform 只影响引擎
            // 与 Dart AOT 产物，flutter_webrtc 等插件自带 jniLibs 仍会全 ABI 打包
            // （x86_64 的 libjingle_peerconnection_so.so 约 15MB，只有模拟器用得上），
            // 必须在 Gradle 层裁掉。裁剪只针对对外分发的 release 包——放在
            // defaultConfig 会连模拟器调试用的 x86_64 一起裁掉，debug 包将缺少
            // libflutter.so，安装后启动即 MissingLibraryException（2026-12-09 实测）。
            // -Emulator 打包（build_apk.ps1 -Emulator）会置 NEXTBOT_INCLUDE_X64=1：
            // 模拟器是 x86_64，缺这个 ABI 时只能跑 ARM 翻译层，TLS 握手慢一个量级，
            // 正好撞上建连超时，表现为「一直正在连接服务器」（2026-12-09 根修）。
            // 2026-12-16 用户定稿：对外分包只发 **arm64-v8a**。armeabi-v7a 只为
            // 32 位老机存在，而高德导航引擎的 .so 每多一个 ABI 就多 12.7MB
            // （libAMapSDK_NAVI + libneonui），32 位机的存量已不值得这个代价。
            // 实际的 ABI 白名单在 defaultConfig.ndk（见上），这里不再重复叠加——
            // buildType 级 `+=` 与 defaultConfig 是并集，压不住 Flutter 插件预置的
            // 32 位清单，正是之前「以为裁了、包里还有」的根因。
            // R8：此前只声明 proguardFiles 却没开 minify，规则从未生效。
            // 开启后 DEX 会被压缩/改名；HMS、JNI 的 keep 规则见 proguard-rules.pro。
            // isShrinkResources 暂不开启：Flutter 插件资源误删风险高于体积收益，待 release 冒烟后再评估。
            isMinifyEnabled = true
            // HMS 可选类 dontwarn 规则（proguard-rules.pro）
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
        debug {
            // 调试构建也带正式身份：HMS/指纹校验对 debug 运行同样生效
            signingConfig = signingConfigs.getByName("nextbot")
            // 模拟器调试要 x86_64：defaultConfig 只留 arm64，这里补回来，
            // 免得 `flutter run -d emulator` 打出没有 libflutter.so 的包
            // （启动即 MissingLibraryException）。debug 包不对外分发，多一套无妨。
            ndk {
                abiFilters.add("x86_64")
            }
        }
    }

    // Gradle 层产物命名 NEXTBOT.apk（不带版本号/变体后缀）。注意 flutter 工具链
    // 构建后仍会把产物拷到 flutter-apk/app-release.apk（工具侧行为拦不住），
    // 对外分发统一走 build_apk.ps1 → 桌面 NEXTBOT.apk。
    applicationVariants.all {
        outputs.all {
            (this as com.android.build.gradle.internal.api.BaseVariantOutputImpl)
                .outputFileName = "NEXTBOT.apk"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.12.0")
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")

    // 厂商推送：华为 HMS Push 直连（2026-10-13 用户定调：移除极光，高可控直连）。
    // 客户端 HmsInstanceId 取 token 上报服务端；服务端经华为 OAuth + Push Kit API 直推。
    // 前置条件（均已就位）：app/agconnect-services.json + AGC 指纹登记。
    implementation("com.huawei.hms:push:6.12.0.300")
    // AGC SDK 基础包（AGC 控制台「添加SDK」引导项；agcp 插件构建期消费上面的 json）
    implementation("com.huawei.agconnect:agconnect-core:1.9.1.304")

    // 远程拍照（camera_capture）：CameraX 后台拍照（前台服务 + camera 类型）
    implementation("androidx.camera:camera-core:1.3.4")
    implementation("androidx.camera:camera-camera2:1.3.4")
    implementation("androidx.camera:camera-lifecycle:1.3.4")
    // LifecycleService：让 CameraCaptureService 持有生命周期绑定 CameraX
    implementation("androidx.lifecycle:lifecycle-service:2.7.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.7.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")
    // CameraX ProcessCameraProvider.getInstance 返回 ListenableFuture（由 guava 提供）
    implementation("com.google.guava:guava:33.5.0-android")

    // 高德定位 SDK（2026-11-18）：GPS + WiFi + 基站 + 传感器融合，设备精度上限。
    // 只有 AmapLocationPlugin 直接使用；未配置 key 时 SDK 不会被初始化。
    implementation("com.amap.api:location:6.4.9")

    // 支付宝 App 支付 SDK（官方 Maven Central 发布）：额度充值时若已安装支付宝，
    // 直接唤起原生收银台，不再跳系统浏览器。仅 Android 原生层使用。
    implementation("com.alipay.sdk:alipaysdk-android:15.8.42@aar")
}

flutter {
    source = "../.."
}

// AGC 配置构建期同步（2026-11-22）：单一源 app/agconnect-services.json →
// build/generated/agc-assets（已注册为 assets.srcDir，见 android.sourceSets）。
// 让 mergeAssets 与 preBuild 都依赖它，保证任何构建变体都不会漏拷。
val syncAgcAssets = tasks.register<Copy>("syncAgcAssets") {
    from(layout.projectDirectory.file("agconnect-services.json"))
    into(layout.buildDirectory.dir("generated/agc-assets"))
}
tasks.matching { it.name.startsWith("merge") && it.name.contains("Assets") }
    .configureEach { dependsOn(syncAgcAssets) }
tasks.named("preBuild") { dependsOn(syncAgcAssets) }

// dev 插件剥离（2026-12-16）：`flutter pub get` 会把 dev 依赖 integration_test 写进
// 共享的 GeneratedPluginRegistrant.java；release 的 javac 找不到 dev 包，直接报
// 「程序包 dev.flutter.plugins.integration_test 不存在」。这里在 release Java 编译
// 前删掉含 integration_test 的行（留下空 try/catch，语法合法），
// 不再依赖 build_apk.ps1 的「删文件再试一次」——那条路每次都被 pub get 重新污染。
tasks.matching { it.name == "compileReleaseJavaWithJavac" }.configureEach {
    doFirst {
        val registrant =
            file("src/main/java/io/flutter/plugins/GeneratedPluginRegistrant.java")
        if (registrant.exists()) {
            val src = registrant.readText()
            if (src.contains("integration_test")) {
                registrant.writeText(
                    src.lines().filterNot { it.contains("integration_test") }.joinToString("\n"),
                )
                logger.lifecycle("GeneratedPluginRegistrant：已剥离 dev 插件 integration_test")
            }
        }
    }
}
