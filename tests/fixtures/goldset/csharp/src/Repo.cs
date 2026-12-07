namespace Gold
{
    public interface IRepo
    {
        void Save();
    }

    public class Base
    {
        public virtual void Setup()
        {
            Util.Log("setup");
        }
    }

    public class FileRepo : Base, IRepo
    {
        public void Save()
        {
        }

        public override void Setup()
        {
            base.Setup();
        }
    }
}
