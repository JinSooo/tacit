package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.ui.components.PhIcons

/** One destination per displayed sentence, regardless of how often the word
 * occurs in the sentence. No stored query or transcript copy. */
internal fun conversationMatches(count: Int, query: String, line: (Int) -> String): List<Int> {
    val needle = query.trim()
    if (needle.isEmpty()) return emptyList()
    return (0 until count).filter { line(it).contains(needle, ignoreCase = true) }
}

@Stable
internal class ConversationFind {
    var query by mutableStateOf<String?>(null)
        private set
    var used by mutableStateOf(false)
        private set

    fun change(value: String?) {
        used = true
        query = value
    }
}

@Composable
internal fun ConversationFindBar(find: ConversationFind, matches: List<Int>?, onMatch: (Int) -> Unit) {
    val query = find.query ?: return
    val strings = uiStrings()
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val count = matches?.size ?: 0
    var index by remember(query.trim(), matches) { mutableIntStateOf(0) }
    fun move(delta: Int) {
        if (count == 0 || matches == null) return
        index = (index + delta + count) % count
        onMatch(matches[index])
    }
    LaunchedEffect(matches, query.trim()) { move(0) }
    val description = strings.text(R.string.find_conversation)
    val counter = strings.text(R.string.find_match, countLabel(if (count > 0) index + 1 else 0), countLabel(count))
    val controls: @Composable RowScope.(Boolean) -> Unit = { stacked ->
        val iconSize = if (stacked) 28.dp else 22.dp
        if (query.isNotBlank() && matches != null) {
            Text("${if (count > 0) index + 1 else 0}/$count",
                Modifier.clearAndSetSemantics { contentDescription = counter }, style = clockStyle, color = tacitColors.muted)
            if (stacked) Spacer(Modifier.weight(1f))
            IconButton(onClick = { move(-1) }, enabled = count > 1) {
                Icon(PhIcons.Down, strings.text(R.string.find_previous), Modifier.size(iconSize).rotate(180f))
            }
            IconButton(onClick = { move(1) }, enabled = count > 1) {
                Icon(PhIcons.Down, strings.text(R.string.find_next), Modifier.size(iconSize))
            }
        }
        IconButton(onClick = { find.change(null) }) {
            Icon(PhIcons.Close, strings.text(R.string.find_close), Modifier.size(iconSize))
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = MobileLayout.gutter.dp, vertical = 8.dp)
        .background(tacitColors.fill, RoundedCornerShape(MobileLayout.fieldRadius.dp))) {
        // The editor is subcomposed during measurement, so its requester
        // must start here, after this content is attached.
        LaunchedEffect(focus) { focus.requestFocus() }
        val stacked = maxWidth < 300.dp || LocalDensity.current.fontScale > 1.25f || count >= 1_000
        Column {
            // Keep the same editor in the composition as the counter grows.
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                BasicTextField(query, { find.change(it) }, Modifier.weight(1f).focusRequester(focus)
                    .semantics { contentDescription = description }.padding(horizontal = 12.dp),
                    singleLine = true, textStyle = MaterialTheme.typography.bodyLarge.copy(color = tacitColors.ink),
                    cursorBrush = SolidColor(tacitColors.accent),
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { keyboard?.hide(); move(0) }),
                    decorationBox = { field ->
                        Box(Modifier.heightIn(min = MobileLayout.control.dp), contentAlignment = Alignment.CenterStart) {
                            if (query.isEmpty()) Text(strings.text(R.string.find_prompt), color = tacitColors.muted)
                            field()
                        }
                    })
                if (!stacked) CompositionLocalProvider(LocalContentColor provides tacitColors.accent) { controls(false) }
            }
            if (stacked) CompositionLocalProvider(LocalContentColor provides tacitColors.accent) {
                Row(Modifier.fillMaxWidth().padding(start = 12.dp),
                    horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) { controls(true) }
            }
        }
    }
}

// Split only a complete, clocked byline. Keep the original AnnotatedString and
// offsets for the menu, clipboard, correction and range-selection actions.
private val findByline = Regex("""^\[(\d{1,2}:\d{2}:\d{2}(?: [AP]M)?)\]\s*([^：:\n]+)[：:]\s*""")

@Composable
internal fun FindSentence(
    text: AnnotatedString, modifier: Modifier, matches: List<IntRange>, selected: Boolean,
) {
    val colors = tacitColors
    val mark = if (selected) SpanStyle(color = colors.onAccent, background = colors.accent) else colors.searchMark
    val marked = remember(text, matches, mark) {
        buildAnnotatedString {
            append(text)
            matches.forEach { addStyle(mark, it.first, it.last + 1) }
        }
    }
    val head = remember(text) { findByline.find(text.text)?.takeIf { it.value.length < text.length } }
    if (head == null || matches.any { it.first < head.value.length }) {
        ReadingText(marked, modifier)
        return
    }
    val speaker = head.groupValues[2]
    Column(modifier.padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp),
            itemVerticalAlignment = Alignment.CenterVertically) {
            Text(speaker, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold,
                color = if (speaker == uiStrings().text(R.string.speaker_me)) colors.accent else colors.ink)
            Text(head.groupValues[1], style = clockStyle, color = colors.muted)
        }
        ReadingText(marked.subSequence(head.value.length, marked.length), style = timelineSummaryStyle)
    }
}
