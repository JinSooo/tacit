package top.jinso.tacit.ui.components

import android.content.Context
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.GenericShape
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
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sign
import kotlin.math.sin

/** 来源对应的手机应用：装了就用它自己的图标，和 Mac 上用真实应用图标一样。包名需同时列在清单的 queries 里。 */
private val sourceApps = mapOf("mac.wechat" to "com.tencent.mm", "windows.wechat" to "com.tencent.mm", Sources.WECHAT to "com.tencent.mm")

/**
 * 没有对应应用时画的来源标记，按“这条是谁留下的”分三类（docs/rules/reading-ui.md）：Tacit 录的用主题色淡底，
 * 你或 AI 写进来的用白纸签，没装的应用的替身用暖灰底。和 Mac 同一份对照表 schema/fixtures/source-marks.json。
 */
internal enum class SourceMarkFamily { RECORDING, WRITTEN, STAND_IN }

internal data class SourceMark(@DrawableRes val glyph: Int, val family: SourceMarkFamily)

internal fun sourceMark(source: String): SourceMark = when (source) {
    Sources.AUDIO -> SourceMark(R.drawable.src_phone_wave, SourceMarkFamily.RECORDING)
    "mac.audio", "windows.audio" -> SourceMark(R.drawable.src_wave, SourceMarkFamily.RECORDING)
    Sources.NOTE, "manual.agent" -> SourceMark(R.drawable.src_pen, SourceMarkFamily.WRITTEN)
    Sources.CORRECTION -> SourceMark(R.drawable.src_fix, SourceMarkFamily.WRITTEN)
    else -> SourceMark(agentSessionTools[source]?.glyph ?: standIn(source), SourceMarkFamily.STAND_IN)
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

/** 连续圆角的方块（超椭圆），和 Mac 的连续圆角、真实应用图标的外形一致。 */
internal val SquircleShape = GenericShape { size, _ ->
    val steps = 64
    for (i in 0 until steps) {
        val t = 2 * PI * i / steps
        val c = cos(t)
        val s = sin(t)
        val x = (size.width / 2 * (1 + sign(c) * abs(c).pow(0.4))).toFloat()
        val y = (size.height / 2 * (1 + sign(s) * abs(s).pow(0.4))).toFloat()
        if (i == 0) moveTo(x, y) else lineTo(x, y)
    }
    close()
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
        val (fill, ink) = when (mark.family) {
            SourceMarkFamily.RECORDING -> colors.accentContainer to colors.accent
            SourceMarkFamily.WRITTEN -> (if (dark) Color(0xFF3A3733) else Color.White) to colors.ink
            SourceMarkFamily.STAND_IN -> (if (dark) Color(0xFF262422) else Color(0xFFEEEAE3)) to colors.readingBody
        }
        val edge = if (dark) Color(0xFFF2EFEA).copy(alpha = .08f) else Color(0xFF1C1B1A).copy(alpha = .09f)
        Box(modifier.size(size).background(fill, SquircleShape).border(0.5.dp, edge, SquircleShape)
            .semantics { contentDescription = name }, contentAlignment = Alignment.Center) {
            Icon(painterResource(mark.glyph), null, Modifier.size(size * 0.7f), tint = ink)
        }
    }
}
