using System;
using System.Collections.Generic;

namespace Gold
{
    public class Main
    {
        private readonly IRepo repo;
        private readonly Client client = new Client();

        public Main(IRepo repo)
        {
            this.repo = repo;
        }

        public void UseClient(Client c)
        {
            c.Configure();
            Util.Log(Util.Format(Util.Factorial(5)));
        }

        public void ViaLocal()
        {
            var other = new Client();
            other.Run();
        }

        public void ViaField()
        {
            client.Run();
            repo.Save();
        }

        public void ViaList(List<Client> cs)
        {
            foreach (var c in cs)
            {
                c.Configure();
            }
            cs[0].Run();
        }

        public void Shutdown()
        {
            Console.WriteLine("bye");
        }
    }
}
