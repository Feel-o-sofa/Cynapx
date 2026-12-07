namespace Gold
{
    public static class Util
    {
        public static string Format(int n)
        {
            return "#" + n;
        }

        public static void Log(string msg)
        {
        }

        public static int Factorial(int n)
        {
            return n <= 1 ? 1 : n * Factorial(n - 1);
        }
    }
}
