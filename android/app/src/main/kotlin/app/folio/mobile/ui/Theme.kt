package app.folio.mobile.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color

val Navy = Color(0xFF14213D); val Gold = Color(0xFFC9A961); val Ink = Color(0xFF0B1220)
private val Dark = darkColorScheme(primary = Gold, onPrimary = Ink, background = Ink, surface = Color(0xFF111A2E), onSurface = Color(0xFFEAEFF7), onBackground = Color(0xFFEAEFF7), secondary = Color(0xFF7FA6E8), error = Color(0xFFFF7B7B))
private val Light = lightColorScheme(primary = Color(0xFF9A7B2F), onPrimary = Color.White, background = Color(0xFFF6F3EC), surface = Color.White, onSurface = Ink, onBackground = Ink, secondary = Color(0xFF2C4F8F), error = Color(0xFFB02E3C))

@Composable fun FolioTheme(content: @Composable () -> Unit) = MaterialTheme(colorScheme = if (isSystemInDarkTheme()) Dark else Light, content = content)

/** Soft colour mesh behind every screen; the "glass" cards sit on top of it. */
@Composable fun backdrop(): Brush {
    val dark = isSystemInDarkTheme()
    return Brush.linearGradient(if (dark) listOf(Color(0xFF0B1220), Color(0xFF14213D), Color(0xFF2A1F3D)) else listOf(Color(0xFFF6F3EC), Color(0xFFEAF0FA), Color(0xFFF7ECF1)))
}
