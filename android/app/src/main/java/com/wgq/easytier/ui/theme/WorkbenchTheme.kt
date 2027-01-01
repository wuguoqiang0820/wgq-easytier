package com.wgq.easytier.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

@Immutable
data class WorkbenchPalette(
    val bg: Color,
    val surface1: Color,
    val surface2: Color,
    val border1: Color,
    val border2: Color,
    val text1: Color,
    val text2: Color,
    val text3: Color,
    val brand: Color,
    val brandSoft: Color,
    val ok: Color,
    val okSoft: Color,
    val warn: Color,
    val warnSoft: Color,
    val err: Color,
    val errSoft: Color,
    val termBg: Color,
    val termBar: Color,
    val termFg: Color,
    val termMuted: Color,
)

private val LightPalette = WorkbenchPalette(
    bg = Color(0xFFF6F7F9),
    surface1 = Color(0xFFFFFFFF),
    surface2 = Color(0xFFEEF1F6),
    border1 = Color(0x1C0F172A),
    border2 = Color(0x330F172A),
    text1 = Color(0xFF181D27),
    text2 = Color(0xFF5C667A),
    text3 = Color(0xFF7B869C),
    brand = Color(0xFF2563EB),
    brandSoft = Color(0x212563EB),
    ok = Color(0xFF16A34A),
    okSoft = Color(0x2116A34A),
    warn = Color(0xFFD97706),
    warnSoft = Color(0x24D97706),
    err = Color(0xFFDC2626),
    errSoft = Color(0x1FDC2626),
    termBg = Color(0xFF0D1117),
    termBar = Color(0xFF161B22),
    termFg = Color(0xFFDBE7F3),
    termMuted = Color(0xFF94A3B8),
)

private val DarkPalette = WorkbenchPalette(
    bg = Color(0xFF0F1218),
    surface1 = Color(0xFF171C27),
    surface2 = Color(0xFF202635),
    border1 = Color(0x2B94A3B8),
    border2 = Color(0x4D94A3B8),
    text1 = Color(0xFFE7ECF5),
    text2 = Color(0xFF94A0B8),
    text3 = Color(0xFF79859E),
    brand = Color(0xFF4F8CFF),
    brandSoft = Color(0x2B4F8CFF),
    ok = Color(0xFF22C55E),
    okSoft = Color(0x2922C55E),
    warn = Color(0xFFF59E0B),
    warnSoft = Color(0x29F59E0B),
    err = Color(0xFFF87171),
    errSoft = Color(0x29EF4444),
    termBg = Color(0xFF0D1117),
    termBar = Color(0xFF161B22),
    termFg = Color(0xFFDBE7F3),
    termMuted = Color(0xFF94A3B8),
)

val LocalWorkbenchPalette = staticCompositionLocalOf { LightPalette }

@Composable
fun WorkbenchTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val palette = if (darkTheme) DarkPalette else LightPalette
    val colorScheme = if (darkTheme) {
        darkColorScheme(
            primary = palette.brand,
            onPrimary = Color.White,
            background = palette.bg,
            onBackground = palette.text1,
            surface = palette.surface1,
            onSurface = palette.text1,
            surfaceVariant = palette.surface2,
            onSurfaceVariant = palette.text2,
            outline = palette.border2,
            error = palette.err,
        )
    } else {
        lightColorScheme(
            primary = palette.brand,
            onPrimary = Color.White,
            background = palette.bg,
            onBackground = palette.text1,
            surface = palette.surface1,
            onSurface = palette.text1,
            surfaceVariant = palette.surface2,
            onSurfaceVariant = palette.text2,
            outline = palette.border2,
            error = palette.err,
        )
    }

    CompositionLocalProvider(LocalWorkbenchPalette provides palette) {
        MaterialTheme(
            colorScheme = colorScheme,
            content = content,
        )
    }
}
