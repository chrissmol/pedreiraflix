package com.pedreiraflix.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** O site diz qual e o servidor da conta; so ele (e o que ele indicar) e buscado direto (ver Direto). */
@CapacitorPlugin(name = "Direto")
public class DiretoPlugin extends Plugin {
    @PluginMethod
    public void permitir(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ok", Direto.permitir(getContext(), call.getString("base", "")));
        call.resolve(ret);
    }
}
