package com.pedreiraflix.app;

import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

/** O cliente padrao do Capacitor, com o video direto (Direto) na frente. */
public class DiretoWebViewClient extends BridgeWebViewClient {
    public DiretoWebViewClient(Bridge bridge) {
        super(bridge);
        Direto.carregar(bridge.getContext());
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        WebResourceResponse r = Direto.tratar(request);
        return r != null ? r : super.shouldInterceptRequest(view, request);
    }
}
