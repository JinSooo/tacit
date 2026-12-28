package top.jinso.tacit.ui

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.ParagraphStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextOverflow

// Only trim the outside edges. At the pause keep the same baseline spacing as a soft wrap.
private fun lineStyle(trim: LineHeightStyle.Trim) =
    ParagraphStyle(lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Proportional, trim))

private fun AnnotatedString.preferredBreak(): Int? {
    if (length > 80 || '\n' in this || paragraphStyles.isNotEmpty()) return null
    // A pause in the middle third keeps either clause from dwarfing the other.
    for (at in length * 2 / 3 downTo maxOf(1, length / 3)) {
        if (this[at - 1] in "。！？；，、" && this[at].isLetterOrDigit()) return at
    }
    // If a final word would be alone, move just the preceding word with it.
    val lastSpace = text.lastIndexOf(' ')
    if (lastSpace !in 1 until lastIndex) return null
    val start = text.lastIndexOf(' ', lastSpace - 1) + 1
    return start.takeIf { it in 1 until lastSpace && this[it].isLetterOrDigit() }
}

/** A lead and its continuation share one selection and one exact accessible string. */
internal fun AnnotatedString.continuedWith(rest: String?): AnnotatedString {
    if (rest.isNullOrEmpty()) return this
    return buildAnnotatedString {
        append(this@continuedWith)
        val first = length
        append(rest)
        val start = first + rest.takeWhile { it == ' ' }.length
        if (start < length) {
            addStyle(readingTextStyle.toParagraphStyle(), start, length)
            addStyle(readingTextStyle.toSpanStyle().copy(fontFamily = FontFamily.SansSerif), start, length)
        }
    }
}

/** Prefer a pause for two-line prose. An explicit boundary can also separate a longer range. */
@Composable
internal fun ReadingText(
    text: CharSequence, modifier: Modifier = Modifier, color: Color = tacitColors.readingBody,
    maxLines: Int = Int.MAX_VALUE, overflow: TextOverflow = TextOverflow.Clip,
    style: TextStyle = readingTextStyle, continuation: String? = null, breakAt: Int? = null,
    onTextLayout: (TextLayoutResult) -> Unit = {},
) {
    val words = remember(text) { text as? AnnotatedString ?: AnnotatedString(text.toString()) }
    val pause = remember(words, breakAt) { breakAt ?: words.preferredBreak() }
    if (pause == null || maxLines < 2) {
        Text(remember(words, continuation) { words.continuedWith(continuation) }, modifier, color = color, style = style, maxLines = maxLines,
            overflow = overflow, onTextLayout = onTextLayout)
        return
    }
    val measure = rememberTextMeasurer()
    BoxWithConstraints(modifier) {
        val limit = if (breakAt == null) 2 else maxLines
        fun layout(value: AnnotatedString) = measure.measure(value, style, maxLines = limit, constraints = constraints)
        val normal = layout(words)
        // Balanced headings can break a word just *before* a comma. Prefer either side of
        // the natural wrap for a clause, but move English words only to fix a lone final word.
        val display = if (normal.lineCount >= 2 && !normal.hasVisualOverflow &&
            (normal.getLineStart(1) > pause || normal.getLineStart(1) < pause && words[pause - 1] != ' ')) {
            // A paragraph boundary changes only layout. Selection, playback and search use the original offsets.
            val split = buildAnnotatedString {
                append(words)
                addStyle(lineStyle(LineHeightStyle.Trim.FirstLineTop), 0, pause)
                addStyle(lineStyle(LineHeightStyle.Trim.LastLineBottom), pause, length)
            }
            if (layout(split).hasVisualOverflow) words else split
        } else words
        Text(remember(display, continuation) { display.continuedWith(continuation) }, color = color, style = style, maxLines = maxLines,
            overflow = overflow, onTextLayout = onTextLayout)
    }
}
