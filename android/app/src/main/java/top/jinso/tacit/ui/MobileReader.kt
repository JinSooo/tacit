package top.jinso.tacit.ui

import android.content.Context
import android.view.View
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.longbridge.nsh.NshView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import top.jinso.tacit.data.ThemeAccent

// Only display fields cross into NSH. Keys stay local to the current page.
// In particular, the host never accepts a record id or an edit from the view.
internal data class ReaderRow(
    val kind: String,
    val text: String,
    val time: String? = null,
    val until: String? = null,
    val title: String? = null,
    val detail: String? = null,
    val marks: List<IntRange> = emptyList(),
    val detailMarks: List<IntRange> = emptyList(),
    val sources: List<String> = emptyList(),
    val byline: String? = null,
    val label: String? = null,
    val lines: Int? = null,
    val subdued: Boolean = false,
    val draft: Boolean = false,
) {
    fun fields(index: Int): Map<String, Any> = buildMap {
        put("key", index.toString())
        put("kind", kind)
        put("text", text)
        time?.let { put("time", it) }
        until?.let { put("until", it) }
        title?.let { put("title", it) }
        detail?.let { put("detail", it) }
        if (marks.isNotEmpty()) put("marks", marks.map { listOf(it.first, it.last + 1) })
        if (detailMarks.isNotEmpty()) put("detailMarks", detailMarks.map { listOf(it.first, it.last + 1) })
        if (sources.isNotEmpty()) put("sources", sources)
        byline?.let { put("byline", it) }
        lines?.let { put("lines", it) }
        if (subdued) put("subdued", true)
        if (draft) put("draft", true)
    }
}

internal data class ReaderStyle(val dark: Boolean, val accent: ThemeAccent, val scale: Float)

internal class ReaderPage(private val inline: Boolean = false) {
    var rows: List<ReaderRow> = emptyList()
        private set
    private var style: ReaderStyle? = null
    private var revision = 0
    var onLayout: (List<Dp>) -> Unit = {}

    fun update(next: List<ReaderRow>, theme: ReaderStyle): Map<String, Any>? {
        if (style == theme && rows == next) return null
        rows = next
        style = theme
        return mapOf(
            "inline" to inline, "revision" to ++revision, "dark" to theme.dark, "accent" to theme.accent.name.lowercase(),
            "rows" to next.mapIndexed { index, row -> row.fields(index) },
        )
    }

    fun detach() {
        // Compose can keep the underlying view alive to bind another group.
        // A delayed layout from the previous owner must not reveal its text.
        revision++
        rows = emptyList()
        style = null
        onLayout = {}
    }

    fun receive(message: Map<*, *>) {
        if (!inline || message["event"] != "layout" ||
            (message["revision"] as? Number)?.toDouble() != revision.toDouble()) return
        val heights = message["heights"] as? List<*> ?: return
        if (heights.size != rows.size) return
        onLayout(heights.map { height ->
            val value = (height as? Number)?.toFloat() ?: return
            if (!value.isFinite() || value <= 0f) return
            value.dp
        })
    }
}

// Map NSH once on a worker. No engine is created until a visible run binds.
private val readerLibrary = lazy {
    try {
        System.loadLibrary("nsh")
        true
    } catch (_: UnsatisfiedLinkError) {
        false
    }
}

internal fun prepareMobileReader() = readerLibrary.value

@Composable
private fun readerReady(): Boolean? {
    if (readerLibrary.isInitialized()) return readerLibrary.value
    return produceState<Boolean?>(null) {
        value = withContext(Dispatchers.IO) { prepareMobileReader() }
    }.value
}

@Composable
internal fun ReaderPreview(rows: List<ReaderRow>, fallback: @Composable () -> Unit) {
    var failed by remember { mutableStateOf(false) }
    if (failed || readerReady() != true) fallback()
    else ReaderSurface(rows, Modifier.fillMaxSize(), onFailure = { failed = true })
}

// Keep bursts of native layout and Compose work small during a fling. Using
// one surface per row increases the number of resident engines instead.
internal const val READER_WINDOW = 4

private class MeasuredRows(val rows: List<ReaderRow>, val scale: Float, val heights: List<Dp>)

// The native lazy list owns scrolling, popups, accessibility and IME insets.
// Each neighbouring run shares a single NSH surface, never a nested scroll view.
@Composable
internal fun ReaderBlock(
    rows: List<ReaderRow>, endPadding: Dp = 0.dp,
    item: @Composable (index: Int, height: Dp?) -> Unit,
) {
    val density = LocalDensity.current
    val scale = density.fontScale
    var measured by remember { mutableStateOf<MeasuredRows?>(null) }
    val prior = measured
    val heights = prior?.takeIf { it.scale == scale && it.rows == rows }?.heights
    // LazyListState restores an offset *inside* the run. A short placeholder
    // would consume that offset in the next run before NSH could answer.
    // Only save the extent. Text, menus and hit targets must be rebuilt.
    val entry = rows.firstOrNull()?.kind == "entry"
    val extent = if (entry) rememberSaveable { mutableIntStateOf(0) } else null
    var failed by remember { mutableStateOf(false) }
    val ready = readerReady()
    val pending = !failed && ready != false && heights == null && entry
    Box(Modifier.fillMaxWidth()) {
        if (!failed && ready == true) {
            ReaderSurface(rows, Modifier.matchParentSize().padding(end = endPadding).alpha(if (heights == null) 0f else 1f),
                inline = true, onLayout = { measured = MeasuredRows(rows, scale, it) },
                onFailure = { failed = true; measured = null })
        }
        if (pending) {
            // Paint the final wrapping and source icons together. Keep the lazy list
            // bounded while waiting and use native rows if measurement ever stalls.
            val line = MobileLayout.entryTop + MobileLayout.entryLine * scale + MobileLayout.entryBottom
            val saved = extent?.intValue ?: 0
            Spacer(Modifier.height(if (saved > 0) with(density) { saved.toDp() } else (rows.size * line).dp))
            LaunchedEffect(rows, scale) {
                delay(MobileLayout.entryWaitMs.toLong())
                if (measured?.rows != rows || measured?.scale != scale) {
                    failed = true
                    measured = null
                }
            }
        }
        if (!pending || prior != null) {
            // A neighbouring summary can change while a popup is open.
            // Keep unchanged rows composed, but place no stale hit targets.
            val content = when {
                pending -> Modifier.layout { _, _ -> layout(0, 0) {} }
                extent != null -> Modifier.onSizeChanged { extent.intValue = it.height }
                else -> Modifier
            }
            Column(content) {
                rows.indices.forEach { index ->
                    if (!pending || prior?.rows?.getOrNull(index) == rows[index]) {
                        item(index, if (pending) prior?.heights?.get(index) else heights?.get(index))
                    }
                }
            }
        }
    }
}

@Composable
private fun ReaderSurface(
    rows: List<ReaderRow>,
    modifier: Modifier,
    inline: Boolean = false,
    onLayout: (List<Dp>) -> Unit = {},
    onFailure: () -> Unit,
) {
    val style = ReaderStyle(tacitColors.ink.luminance() > .5f, LocalAccent.current, LocalDensity.current.fontScale)
    AndroidView(
        modifier = modifier,
        factory = { context -> ReaderView(context, inline) },
        onReset = if (inline) ReaderView::reset else null,
        onRelease = { view ->
            view.reset()
            view.destroy()
        },
        update = { view -> view.bind(rows, style, onLayout, onFailure) },
    )
}

// Keep the revision on the view, not on the lazy item. Compose may reuse
// the same view in another item after discarding that item's remember state.
private class ReaderView @JvmOverloads constructor(
    context: Context, inline: Boolean = false,
) : NshView(context) {
    private val page = ReaderPage(inline)
    private var loaded = false
    private var stopped = false
    private var failure: (() -> Unit)? = null

    init {
        if (inline) importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        setAppErrorListener { error ->
            if (error.isFatal) post {
                stopped = true
                failure?.invoke()
            }
        }
        handle("reader") { data, _ -> (data as? Map<*, *>)?.let(page::receive) }
    }

    fun bind(rows: List<ReaderRow>, style: ReaderStyle, onLayout: (List<Dp>) -> Unit, onFailure: () -> Unit) {
        if (stopped) return onFailure()
        failure = onFailure
        page.onLayout = onLayout
        val data = page.update(rows, style) ?: return
        setFontScale(style.scale)
        if (loaded) {
            if (!send("page", data)) onFailure()
        } else {
            loaded = setParams(data) && loadAssetBundle("nsh")
            if (!loaded) onFailure()
        }
    }

    fun reset() {
        failure = null
        page.detach()
    }
}

internal fun <T> readerRuns(
    items: List<T>, window: Int = READER_WINDOW, supported: (T) -> Boolean,
): List<List<T>> {
    val runs = mutableListOf<List<T>>()
    var start = 0
    while (start < items.size) {
        var end = start + 1
        if (supported(items[start])) {
            while (end < items.size && end - start < window && supported(items[end])) end++
        }
        runs.add(items.subList(start, end))
        start = end
    }
    return runs
}
