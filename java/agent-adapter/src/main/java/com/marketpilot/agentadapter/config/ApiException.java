package com.marketpilot.agentadapter.config;

import org.springframework.http.HttpStatus;

// 返回给 MarketPilot 的结构化错误：code 与 contracts 里的 PortErrorCode 一致（NOT_FOUND / INVALID_ARGS / PERMISSION_DENIED / TRANSIENT）
public class ApiException extends RuntimeException {
    private final String code;
    private final HttpStatus status;

    public ApiException(String code, HttpStatus status, String message) {
        super(message);
        this.code = code;
        this.status = status;
    }

    public static ApiException notFound(String message) {
        return new ApiException("NOT_FOUND", HttpStatus.NOT_FOUND, message);
    }

    public static ApiException invalid(String message) {
        return new ApiException("INVALID_ARGS", HttpStatus.BAD_REQUEST, message);
    }

    public static ApiException denied(String message) {
        return new ApiException("PERMISSION_DENIED", HttpStatus.FORBIDDEN, message);
    }

    public String code() {
        return code;
    }

    public HttpStatus status() {
        return status;
    }
}
