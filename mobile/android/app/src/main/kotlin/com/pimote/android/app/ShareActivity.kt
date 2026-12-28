package com.pimote.android.app

import android.content.ContentResolver
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.BadParcelableException
import android.os.Bundle
import android.os.Parcelable
import android.os.Process
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.browser.trusted.TrustedWebActivityIntentBuilder
import androidx.browser.trusted.sharing.ShareData
import androidx.browser.trusted.sharing.ShareTarget
import androidx.core.content.IntentCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

class ShareActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val files = try {
            intent.sharedUris()
        } catch (_: BadParcelableException) {
            emptyList()
        }
        if (files.isEmpty() || !files.all(::canForward)) {
            endShare("Pimote couldn’t read the shared files. Try sharing them again from the source app.")
            return
        }
        lifecycleScope.launch {
            val settings = pimoteContainer.settings
            settings.loaded.first { it }
            val server = settings.current.value
            when {
                server == null -> endShare("Set up a server in Pimote, then share the files again.")
                openTrustedWebActivity(Uri.parse(server.pimoteOrigin), files, server) -> finish()
                else -> endShare("Pimote couldn’t open a verified browser for ${server.label}. Open Pimote to check the connection, then share again.")
            }
        }
    }

    private fun canForward(uri: Uri): Boolean {
        val authority = uri.authority?.substringAfter('@')?.takeIf { it.isNotEmpty() } ?: return false
        return uri.scheme == ContentResolver.SCHEME_CONTENT &&
            packageManager.resolveContentProvider(authority, 0)?.applicationInfo?.uid != Process.myUid() &&
            checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun endShare(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        finish()
    }
}

internal fun Intent.sharedUris(): List<Uri> {
    val streams = when (action) {
        Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(this, Intent.EXTRA_STREAM, Uri::class.java))
        Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(this, Intent.EXTRA_STREAM, Parcelable::class.java)
            .orEmpty().filterIsInstance<Uri>()
        else -> return emptyList()
    }
    return streams.ifEmpty {
        val clip = clipData ?: return emptyList()
        (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
    }.distinct()
}

internal fun TrustedWebActivityIntentBuilder.shareFiles(origin: Uri, files: List<Uri>) = setShareParams(
    ShareTarget(
        origin.buildUpon().path("/_share").build().toString(),
        ShareTarget.METHOD_POST,
        ShareTarget.ENCODING_TYPE_MULTIPART,
        ShareTarget.Params(null, null, listOf(ShareTarget.FileFormField("files", listOf("*/*")))),
    ),
    ShareData(null, null, files),
)
