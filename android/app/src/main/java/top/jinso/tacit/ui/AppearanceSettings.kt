package top.jinso.tacit.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import top.jinso.tacit.R
import top.jinso.tacit.data.DisplayMode
import top.jinso.tacit.data.Preferences
import top.jinso.tacit.data.ThemeAccent
import top.jinso.tacit.ui.components.GroupCard
import top.jinso.tacit.ui.components.GroupDivider
import top.jinso.tacit.ui.components.SectionLabel

internal fun DisplayMode.title(): Int = when (this) {
    DisplayMode.SYSTEM -> R.string.appearance_system
    DisplayMode.LIGHT -> R.string.appearance_light
    DisplayMode.DARK -> R.string.appearance_dark
}

@Composable
internal fun AppearanceSettings(prefs: Preferences) {
    val appearance by prefs.appearance.collectAsState()
    val strings = uiStrings()
    val dark = appearance.mode.dark ?: isSystemInDarkTheme()
    SectionLabel(strings.text(R.string.appearance_mode))
    GroupCard {
        Column(Modifier.selectableGroup()) {
            DisplayMode.entries.forEachIndexed { index, mode ->
                if (index > 0) GroupDivider()
                AppearanceChoice(strings.text(mode.title()), appearance.mode == mode) { prefs.setDisplayMode(mode) }
            }
        }
    }
    SectionLabel(strings.text(R.string.theme_accent))
    GroupCard {
        Column(Modifier.selectableGroup()) {
            ThemeAccent.entries.forEachIndexed { index, accent ->
                if (index > 0) GroupDivider()
                val name = when (accent) {
                    ThemeAccent.JADE -> R.string.accent_jade
                    ThemeAccent.BLUE -> R.string.accent_blue
                    ThemeAccent.PLUM -> R.string.accent_plum
                }
                AppearanceChoice(strings.text(name), appearance.accent == accent, paletteFor(accent, dark).accent) { prefs.setThemeAccent(accent) }
            }
        }
    }
}

@Composable
private fun AppearanceChoice(label: String, selected: Boolean, swatch: Color? = null, choose: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
        .selectable(selected, role = Role.RadioButton, onClick = choose).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        if (swatch != null) Spacer(Modifier.size(16.dp).background(swatch, CircleShape))
        Text(label, Modifier.weight(1f))
        RadioButton(selected, onClick = null)
    }
}
