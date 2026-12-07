<?php

namespace Gold;

class Util
{
    public static function format(int $n): string
    {
        return "#" . $n;
    }

    public static function log(string $msg): void
    {
    }

    public static function factorial(int $n): int
    {
        return $n <= 1 ? 1 : $n * self::factorial($n - 1);
    }
}
