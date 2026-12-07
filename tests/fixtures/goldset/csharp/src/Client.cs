namespace Gold
{
    public class Client
    {
        public string Configure()
        {
            return Util.Format(1);
        }

        public string Run()
        {
            return this.Configure();
        }
    }
}
