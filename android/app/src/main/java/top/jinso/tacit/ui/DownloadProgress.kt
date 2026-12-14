package top.jinso.tacit.ui

import android.text.format.Formatter
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.*
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.ui.components.Caption
import top.jinso.tacit.ui.components.ProgressLine
import top.jinso.tacit.ui.components.TextAction

/** A transfer belongs to its row. The amount and action can wrap independently on a narrow screen. */
@Composable
internal fun DownloadProgress(
    label: String,
    modifier: Modifier = Modifier,
    received: Long = 0,
    total: Long? = null,
    cancel: (() -> Unit)? = null,
) {
    val strings = uiStrings()
    val context = LocalContext.current
    val size = total?.takeIf { it > 0 }
    val fraction = if (size != null && received > 0) (received.toFloat() / size).coerceIn(0f, 1f) else null
    Column(modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            if (size != null && received > 0) Text(
                strings.text(R.string.download_percent, (received * 100 / size).coerceIn(0, 100)),
                color = tacitColors.accent, fontWeight = FontWeight.Medium,
            )
        }
        Spacer(Modifier.height(8.dp))
        val rail = Modifier.fillMaxWidth().semantics { contentDescription = label }
        if (fraction == null) {
            ProgressLine(rail, delayed = false)
        } else {
            val progress by animateFloatAsState(fraction, Motion.polled(), label = "download")
            LinearProgressIndicator(
                progress = { progress }, modifier = rail, color = tacitColors.accent,
                trackColor = tacitColors.line, gapSize = 0.dp, drawStopIndicator = {},
            )
        }
        if (cancel != null || size != null || received > 0) {
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                itemVerticalAlignment = Alignment.CenterVertically) {
                val amount = when {
                    size == null && received == 0L -> null
                    size == null -> Formatter.formatFileSize(context, received)
                    received == 0L -> strings.text(R.string.download_total, Formatter.formatFileSize(context, size))
                    else -> strings.text(R.string.download_amount, Formatter.formatFileSize(context, received),
                        Formatter.formatFileSize(context, size))
                }
                if (amount != null) Caption(amount, Modifier.padding(top = 8.dp, bottom = 8.dp, end = 8.dp))
                if (cancel != null) TextAction(strings.text(R.string.download_cancel), cancel)
            }
        }
    }
}

@Composable
internal fun DownloadProblem(message: String, action: String, retry: () -> Unit, modifier: Modifier = Modifier) {
    FlowRow(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
        itemVerticalAlignment = Alignment.CenterVertically) {
        Caption(message, Modifier.padding(vertical = 8.dp), color = tacitColors.attention)
        TextAction(action, retry, color = tacitColors.accent)
    }
}
