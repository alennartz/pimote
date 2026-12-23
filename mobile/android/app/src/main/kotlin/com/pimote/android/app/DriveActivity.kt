package com.pimote.android.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import com.pimote.android.car.DriveSheet
import com.pimote.android.ui.theme.PhoneTheme

/** The Drive shortcut opens the picker without disturbing the browser task. */
class DriveActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val app = pimoteContainer
        setContent {
            PhoneTheme(app, directoryOpen = true) {
                DriveSheet(app, onClose = ::finish)
            }
        }
    }
}
