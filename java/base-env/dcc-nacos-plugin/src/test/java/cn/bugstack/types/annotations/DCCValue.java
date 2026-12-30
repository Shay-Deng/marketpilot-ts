package cn.bugstack.types.annotations;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

// 测试替身：和底座 big-market-types 里的注解同名同包同结构。
// 插件按类名识别注解，不在编译期依赖底座 jar，所以测试里放一份同名注解即可。
@Retention(RetentionPolicy.RUNTIME)
@Target({ElementType.FIELD})
public @interface DCCValue {
    String value() default "";
}
