package app.folio.mobile

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import app.folio.core.GeoFix
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

fun hasLocationPermission(c: Context) = ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
    ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

/** One foreground reading at the moment the user taps clock-in/out. Nothing is stored on the phone and nothing is read in the background. */
@Suppress("MissingPermission")
suspend fun currentFix(c: Context): GeoFix? {
    if (!hasLocationPermission(c)) return null
    val src = CancellationTokenSource()
    return suspendCancellableCoroutine { k ->
        LocationServices.getFusedLocationProviderClient(c).getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, src.token)
            .addOnSuccessListener { l -> k.resume(l?.let { GeoFix(it.latitude, it.longitude, it.accuracy.toDouble()) }) }.addOnFailureListener { k.resume(null) }
        k.invokeOnCancellation { src.cancel() }
    }
}
