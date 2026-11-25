package com.pimote.android.car

import android.content.Intent
import androidx.car.app.Screen
import androidx.car.app.Session

class PimoteCarSession : Session() {
    override fun onCreateScreen(intent: Intent): Screen = CallPickerScreen(carContext)
}
