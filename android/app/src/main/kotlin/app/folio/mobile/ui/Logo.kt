package app.folio.mobile.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

private val GoldA = Color(0xFFFFF3C4); private val GoldB = Color(0xFFE2BD62); private val GoldC = Color(0xFFA67C27); private val Ivory = Color(0xFFF4F1EA)

private fun arch() = Path().apply {
    moveTo(22f, 82f); lineTo(22f, 47f); cubicTo(22f, 31f, 36f, 20f, 48f, 9f); cubicTo(60f, 20f, 74f, 31f, 74f, 47f); lineTo(74f, 82f); close()
}
private fun door() = Path().apply {
    moveTo(35f, 82f); lineTo(35f, 52f); cubicTo(35f, 44f, 41f, 38f, 48f, 32f); cubicTo(55f, 38f, 61f, 44f, 61f, 52f); lineTo(61f, 82f); close()
}

/** The mark: a pointed arch laid in alternating ivory and gold courses (“ablaq” masonry). Drawn in code so it is sharp at any size and needs no image file. */
@Composable fun AlablaqLogo(size: Dp, modifier: Modifier = Modifier, boxed: Boolean = true) {
    Canvas(modifier.size(size)) {
        val k = this.size.width / 96f
        withTransform({ scale(k, k, Offset.Zero) }) {
            if (boxed) drawRoundRect(Brush.radialGradient(listOf(Color(0xFF22305A), Color(0xFF0F1830), Color(0xFF060A14)), center = Offset(30f, 14f), radius = 110f), size = Size(96f, 96f), cornerRadius = CornerRadius(24f, 24f))
            val gold = Brush.linearGradient(listOf(GoldA, GoldB, GoldC), start = Offset(20f, 8f), end = Offset(76f, 86f))
            clipPath(arch()) {
                var y = 8f; var i = 0
                while (y < 86f) { if (i % 2 == 0) drawRect(gold, Offset(20f, y), Size(56f, 12f)) else drawRect(Ivory, Offset(20f, y), Size(56f, 12f)); y += 11f; i++ }
            }
            drawPath(door(), Brush.verticalGradient(listOf(Color(0xFF2B3D73), Color(0xFF0A1020)), startY = 32f, endY = 82f))
        }
    }
}

/** Faint logo behind every screen, bottom corner, so the app always feels branded without getting in the way of content. */
@Composable fun LogoWatermark() {
    Box(Modifier.fillMaxSize()) { AlablaqLogo(380.dp, Modifier.align(Alignment.BottomEnd).offset(x = 90.dp, y = 60.dp).alpha(0.07f), boxed = false) }
}
