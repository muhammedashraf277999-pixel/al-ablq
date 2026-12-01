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
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

private val Teal = Color(0xFF3FC4CE); private val GoldL = Color(0xFFF4C552); private val GoldR = Color(0xFFD9981C)

/** The mark: an "M" drawn as a measured line (teal) meeting a gold pin, standing on a gold baseline. Drawn in code so it is sharp at any size and needs no image file. */
@Composable fun AppLogo(size: Dp, modifier: Modifier = Modifier, boxed: Boolean = true) {
    Canvas(modifier.size(size)) {
        val k = this.size.width / 96f
        withTransform({ scale(k, k, Offset.Zero) }) {
            if (boxed) {
                drawRoundRect(Brush.linearGradient(listOf(Color(0xFF235F96), Color(0xFF0C2847)), start = Offset.Zero, end = Offset(96f, 96f)), size = Size(96f, 96f), cornerRadius = CornerRadius(22f, 22f))
                drawRoundRect(Brush.verticalGradient(listOf(Color.White.copy(alpha = 0.2f), Color.Transparent), startY = 0f, endY = 52f), size = Size(96f, 48f), cornerRadius = CornerRadius(22f, 22f))
            }
            val st = Stroke(width = 7.4f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            drawPath(Path().apply { moveTo(27f, 67f); lineTo(27f, 22f); lineTo(48f, 53.5f); lineTo(69f, 22f); lineTo(69f, 67f) }, Color.White, style = st)
            drawPath(Path().apply { moveTo(27f, 22f); lineTo(48f, 53.5f) }, Teal, style = st)
            val gold = Brush.horizontalGradient(listOf(GoldL, GoldR), startX = 23f, endX = 73f)
            drawCircle(Color(0xFF0F3257), radius = 5f, center = Offset(48f, 57.2f)); drawCircle(gold, radius = 5f, center = Offset(48f, 57.2f), style = Stroke(width = 2.8f))
            drawRoundRect(gold, topLeft = Offset(23f, 74f), size = Size(50f, 4.4f), cornerRadius = CornerRadius(2.2f, 2.2f))
        }
    }
}

/** Faint logo behind every screen, bottom corner, so the app always feels branded without getting in the way of content. */
@Composable fun LogoWatermark() {
    Box(Modifier.fillMaxSize()) { AppLogo(380.dp, Modifier.align(Alignment.BottomEnd).offset(x = 90.dp, y = 60.dp).alpha(0.07f), boxed = false) }
}
