package top.jinso.tacit.ui.components

import android.content.Context
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.core.graphics.drawable.toBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.sources.Sources
import top.jinso.tacit.ui.agentSessionTools
import top.jinso.tacit.ui.tacitColors
import top.jinso.tacit.ui.uiFormat
import java.util.concurrent.ConcurrentHashMap

/** 来源对应的手机应用：装了就用它自己的图标，和 Mac 上用真实应用图标一样。包名需同时列在清单的 queries 里。 */
private val sourceApps = mapOf("mac.wechat" to "com.tencent.mm", "windows.wechat" to "com.tencent.mm", Sources.WECHAT to "com.tencent.mm")

/**
 * 没有对应应用时画的无框来源图标（docs/rules/reading-ui.md）：不加底色方块与外框，
 * 按来源类别用 Tacit 同色系的低饱和矿物色。和 Mac 同一份对照表 schema/fixtures/source-marks.json。
 */
internal enum class SourceMarkFamily { RECORDING, WRITTEN, STAND_IN }

internal enum class SourceMarkTone { ACCENT, OCHRE, PLUM, BLUE, JADE, NEUTRAL }

internal data class SourceMark(
    @DrawableRes val glyph: Int,
    val family: SourceMarkFamily,
    val tone: SourceMarkTone,
)

internal fun sourceMark(source: String): SourceMark = when (source) {
    "watch.audio" -> SourceMark(R.drawable.src_watch_wave, SourceMarkFamily.RECORDING, SourceMarkTone.ACCENT)
    Sources.AUDIO -> SourceMark(R.drawable.src_phone_wave, SourceMarkFamily.RECORDING, SourceMarkTone.ACCENT)
    "mac.audio", "windows.audio" -> SourceMark(R.drawable.src_wave, SourceMarkFamily.RECORDING, SourceMarkTone.ACCENT)
    Sources.NOTE, "manual.agent" -> SourceMark(R.drawable.src_pen, SourceMarkFamily.WRITTEN, SourceMarkTone.OCHRE)
    Sources.CORRECTION -> SourceMark(R.drawable.src_fix, SourceMarkFamily.WRITTEN, SourceMarkTone.OCHRE)
    else -> {
        val glyph = agentSessionTools[source]?.glyph ?: standIn(source)
        SourceMark(glyph, SourceMarkFamily.STAND_IN, standInTone(glyph))
    }
}

@DrawableRes
private fun standIn(source: String): Int = when (source) {
    "mac.wechat", "windows.wechat", Sources.WECHAT -> R.drawable.src_chats_circle
    "mac.browser", "windows.browser" -> R.drawable.src_globe
    "mac.shell" -> R.drawable.src_terminal_window
    "mac.screen", "windows.screen", "mac.app" -> R.drawable.src_app_window
    Sources.NOTIFICATION -> R.drawable.src_chat_circle_dots
    Sources.USAGE -> R.drawable.src_device_mobile
    else -> R.drawable.src_squares_four
}

private fun standInTone(@DrawableRes glyph: Int): SourceMarkTone = when (glyph) {
    R.drawable.src_asterisk, R.drawable.src_open_ai_logo -> SourceMarkTone.PLUM
    R.drawable.src_globe, R.drawable.src_terminal_window, R.drawable.src_app_window,
    R.drawable.src_device_mobile, R.drawable.src_file_text -> SourceMarkTone.BLUE
    R.drawable.src_chats_circle, R.drawable.src_chat_circle_dots -> SourceMarkTone.JADE
    else -> SourceMarkTone.NEUTRAL
}

private object AppIcons {
    private val cache = ConcurrentHashMap<String, ImageBitmap>()
    fun cached(pkg: String): ImageBitmap? = cache[pkg]
    fun load(context: Context, pkg: String): ImageBitmap? = cache[pkg] ?: try {
        context.packageManager.getApplicationIcon(pkg).toBitmap(96, 96).asImageBitmap().also { cache[pkg] = it }
    } catch (_: android.content.pm.PackageManager.NameNotFoundException) { null }
      catch (_: android.content.res.Resources.NotFoundException) { null }
      catch (_: SecurityException) { null }
}

@Composable
internal fun SourceIcon(source: String, size: Dp = 16.dp, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val tool = agentSessionTools[source]
    val pkg = tool?.appPackage ?: sourceApps[source]
    val app by key(pkg) {
        produceState(pkg?.let(AppIcons::cached)) {
            if (pkg != null) value = withContext(Dispatchers.IO) { AppIcons.load(context.applicationContext, pkg) }
        }
    }
    val name = uiFormat().sourceName(source)
    val icon = app
    if (icon != null) {
        Image(icon, name, modifier.size(size))
    } else {
        val mark = sourceMark(source)
        val colors = tacitColors
        val dark = colors.paper.luminance() < 0.5f
        val tint = when (mark.tone) {
            SourceMarkTone.ACCENT -> colors.accent
            SourceMarkTone.OCHRE -> if (dark) Color(0xFFD99F6C) else Color(0xFFA46434)
            SourceMarkTone.PLUM -> if (dark) Color(0xFFC99BC1) else Color(0xFF80536E)
            SourceMarkTone.BLUE -> if (dark) Color(0xFF8EB2D9) else Color(0xFF42658B)
            SourceMarkTone.JADE -> if (dark) Color(0xFF7DB8A9) else Color(0xFF3B7468)
            SourceMarkTone.NEUTRAL -> colors.readingBody
        }
        Box(modifier.size(size).semantics { contentDescription = name }, contentAlignment = Alignment.Center) {
            Icon(painterResource(mark.glyph), null, Modifier.size(size * 0.88f), tint = tint)
        }
    }
}
