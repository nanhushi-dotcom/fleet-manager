package cn.jyfy.fleet;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 自更新插件必须在这里注册：registerPlugin 要在 super.onCreate 之前调用，
        // 否则 Bridge 初始化时插件表里还没有它 —— 表现是前端 registerPlugin
        // 拿到的对象方法全都不存在（"not implemented"）。
        registerPlugin(FleetUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
