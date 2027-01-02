package top.jinso.tacit.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import top.jinso.tacit.R
import top.jinso.tacit.ui.components.PhIcons

@Composable
internal fun RecordingMark(on: Boolean) {
    Icon(if (on) PhIcons.Wave else PhIcons.Microphone, null, Modifier.size(MobileLayout.statusMark.dp),
        tint = if (on) tacitColors.accent else tacitColors.muted)
}

/** Keep consent next to the action. A long translation or a larger font moves
 * the whole button below the copy, without measuring text a second time. */
@Composable
internal fun RecordingPrompt(title: String, enabled: Boolean, onStart: () -> Unit, introduction: Boolean = false) {
    val strings = uiStrings()
    val ink = tacitColors
    val consent = strings.text(R.string.recording_consent)
    val label = strings.text(R.string.turn_on)
    val action: @Composable (Modifier) -> Unit = { modifier ->
        Button(
            onClick = onStart, enabled = enabled, shape = CircleShape,
            colors = ButtonDefaults.buttonColors(
                containerColor = if (introduction) ink.accent else ink.accentContainer,
                contentColor = if (introduction) ink.onAccent else ink.accent,
            ),
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 7.dp),
            modifier = modifier.heightIn(min = if (introduction) 52.dp else MobileLayout.button.dp),
        ) {
            val icon = with(LocalDensity.current) { MobileLayout.recordIcon.sp.toDp().coerceAtMost(28.dp) }
            Icon(PhIcons.MicrophoneFill, null, Modifier.size(icon))
            Spacer(Modifier.width(6.dp))
            Text(label, fontSize = if (introduction) MobileLayout.headingSize.sp else 15.sp,
                lineHeight = 21.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
        }
    }
    if (introduction) {
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            action(Modifier.widthIn(max = 356.dp).fillMaxWidth())
            Text(consent, color = ink.readingBody, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center)
        }
    } else {
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Column(Modifier.align(Alignment.CenterVertically).padding(end = MobileLayout.recordGap.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(title, color = ink.ink, style = MaterialTheme.typography.titleSmall,
                    fontSize = MobileLayout.headingSize.sp, lineHeight = 23.sp, fontWeight = FontWeight.SemiBold)
                Text(consent, color = ink.muted, style = MaterialTheme.typography.bodySmall, fontSize = 13.sp, lineHeight = 18.sp)
            }
            action(Modifier.align(Alignment.CenterVertically))
        }
    }
}
