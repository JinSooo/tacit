package top.jinso.tacit.wechat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.i18n.UiStrings
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

@Composable
internal fun WeChatShareCard(
    state: WeChatShareState,
    strings: UiStrings,
    onChoose: (WeChatOwnerChoice) -> Unit,
    onRename: (String) -> Unit,
    onSave: (String) -> Unit,
    onCancel: () -> Unit,
    onConnect: () -> Unit,
) {
    Box(
        Modifier.fillMaxSize().imePadding().windowInsetsPadding(WindowInsets.safeDrawing),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Surface(
            Modifier.widthIn(max = 560.dp).fillMaxWidth().padding(12.dp),
            color = MaterialTheme.colorScheme.surface,
            shape = RoundedCornerShape(20.dp),
            shadowElevation = 8.dp,
        ) {
            Column(
                Modifier.verticalScroll(rememberScrollState()).padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                when (state) {
                    WeChatShareState.Loading, WeChatShareState.Saving -> LinearProgressIndicator(Modifier.fillMaxWidth())
                    WeChatShareState.Connect -> {
                        Text(strings.text(R.string.wechat_import_connect_hint))
                        Button(onConnect, Modifier.align(Alignment.End)) { Text(strings.text(R.string.wechat_import_connect)) }
                    }
                    WeChatShareState.NotChat -> ShareMessage(strings.text(R.string.wechat_import_not_chat), strings, onCancel)
                    WeChatShareState.OnlyMedia -> ShareMessage(strings.text(R.string.wechat_import_only_media), strings, onCancel)
                    WeChatShareState.Failed -> ShareMessage(strings.text(R.string.save_failed), strings, onCancel)
                    is WeChatShareState.Saved -> {
                        val result = state.result
                        // A zero count takes no line: a batch saved before leads with that instead of "saved 0".
                        val allSavedBefore = result.saved == 0 && result.previouslySaved > 0
                        Text(
                            if (allSavedBefore) strings.quantity(R.plurals.wechat_import_previous, result.previouslySaved, result.previouslySaved)
                            else strings.quantity(R.plurals.wechat_import_saved, result.saved, result.saved),
                            style = MaterialTheme.typography.titleMedium,
                        )
                        if (result.skipped > 0) Text(strings.quantity(R.plurals.wechat_import_skipped, result.skipped, result.skipped))
                        if (!allSavedBefore && result.previouslySaved > 0) {
                            Text(strings.quantity(R.plurals.wechat_import_previous, result.previouslySaved, result.previouslySaved))
                        }
                    }
                    is WeChatShareState.Form -> ShareForm(state, strings, onChoose, onRename, onSave, onCancel)
                }
            }
        }
    }
}

@Composable
private fun ShareMessage(message: String, strings: UiStrings, close: () -> Unit) {
    Text(message)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        TextButton(close) { Text(strings.text(R.string.close)) }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ShareForm(
    form: WeChatShareState.Form, strings: UiStrings, onChoose: (WeChatOwnerChoice) -> Unit,
    onRename: (String) -> Unit, onSave: (String) -> Unit, onCancel: () -> Unit,
) {
    val locale = LocalConfiguration.current.locales[0] ?: Locale.ENGLISH
    val count = form.batch.messages.size
    Text(strings.quantity(R.plurals.wechat_import_header, count, count, shareTimeRange(form.batch, locale)),
        style = MaterialTheme.typography.titleMedium)
    if (form.asksWho) {
        Text(strings.text(R.string.wechat_import_who))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (speaker in form.batch.speakers) {
                val choice = WeChatOwnerChoice(speaker)
                FilterChip(form.choice == choice, { onChoose(choice) }, { Text(speaker) })
            }
            val nobody = WeChatOwnerChoice(null)
            FilterChip(form.choice == nobody, { onChoose(nobody) }, { Text(strings.text(R.string.wechat_import_nobody)) })
        }
    }
    val suggested = suggestedName(form, strings)
    if (form.asksName) {
        OutlinedTextField(
            value = form.enteredName ?: form.hubChat ?: suggested,
            onValueChange = onRename,
            label = { Text(strings.text(R.string.wechat_import_chat_name)) },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        )
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
        TextButton(onCancel) { Text(strings.text(R.string.cancel)) }
        Button(
            onClick = { onSave(form.matched?.name ?: form.enteredName?.trim().orEmpty().ifEmpty { form.hubChat ?: suggested }) },
            enabled = !form.asksWho || form.choice != null,
        ) { Text(strings.text(R.string.wechat_import_save)) }
    }
}

private fun suggestedName(form: WeChatShareState.Form, strings: UiStrings): String {
    val speakers = chatNameSpeakers(form.batch.speakers, form.otherSpeakers)
    if (speakers.size == 1) return speakers.single()
    val names = speakers.take(3).joinToString(strings.text(R.string.wechat_import_name_separator))
    return if (speakers.size <= 3) names else strings.quantity(R.plurals.wechat_import_more_names, speakers.size, names, speakers.size)
}

/** The people a new chat is named after: everyone but the user, busiest first; the user alone when nobody else spoke. */
internal fun chatNameSpeakers(speakers: List<String>, others: Set<String>): List<String> =
    speakers.filter(others::contains).ifEmpty { speakers }

private fun shareTimeRange(batch: WeChatBatch, locale: Locale): String {
    val first = batch.messages.minOf { it.time }
    val last = batch.messages.maxOf { it.time }
    val date = DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale)
    val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale)
    val start = "${date.format(first)} ${time.format(first)}"
    if (first == last) return start
    val end = if (first.toLocalDate() == last.toLocalDate()) time.format(last) else "${date.format(last)} ${time.format(last)}"
    return "$start – $end"
}
