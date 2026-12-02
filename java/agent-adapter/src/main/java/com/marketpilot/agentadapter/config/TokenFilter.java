package com.marketpilot.agentadapter.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

// /agent/v1/** 必须带 X-Agent-Token；健康检查不需要
@Component
public class TokenFilter extends OncePerRequestFilter {
    private final byte[] token;

    public TokenFilter(AdapterProperties props) {
        this.token = props.token() == null ? new byte[0] : props.token().getBytes(StandardCharsets.UTF_8);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !request.getRequestURI().startsWith("/agent/v1/");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
        String got = req.getHeader("X-Agent-Token");
        // 常量时间比较，避免按响应时间猜令牌
        boolean ok = token.length > 0 && got != null && MessageDigest.isEqual(token, got.getBytes(StandardCharsets.UTF_8));
        if (!ok) {
            res.setStatus(401);
            res.setContentType("application/json;charset=UTF-8");
            res.getWriter().write("{\"code\":\"PERMISSION_DENIED\",\"message\":\"缺少或错误的 X-Agent-Token\"}");
            return;
        }
        chain.doFilter(req, res);
    }
}
